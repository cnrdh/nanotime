export interface RouteMatcher {
  exec(
    url: URL,
  ): { pathname: { input: string; groups: Record<string, string | undefined> } } | null;
}

const regexRoute = (
  regex: RegExp,
  groupNames: readonly string[],
  defaults: Record<string, string> = {},
  decoders: Record<string, (raw: string) => string> = {},
): RouteMatcher => ({
  exec(url: URL) {
    const m = regex.exec(url.pathname);
    if (!m) return null;
    const groups: Record<string, string | undefined> = { ...defaults };
    for (let i = 0; i < groupNames.length; i++) {
      const raw = m[i + 1];
      if (raw !== undefined) {
        const key = groupNames[i];
        const decode = decoders[key] ?? decodeURIComponent;
        try {
          groups[key] = decode(raw);
        } catch {
          groups[key] = raw;
        }
      }
    }
    return { pathname: { input: url.pathname, groups } };
  },
});

export interface RouteSpec {
  element: string;
  matcher: RouteMatcher;
}

export const routes: readonly RouteSpec[] = [
  { element: "t0-home", matcher: regexRoute(/^\/$/, []) },
  { element: "t0-account", matcher: regexRoute(/^\/account\/?$/, []) },
  { element: "t0-signup", matcher: regexRoute(/^\/signup\/?$/, []) },
  { element: "t0-athletes", matcher: regexRoute(/^\/athletes\/?$/, []) },
  // Explicit /race/new MUST precede /race/:id so "new" is not parsed as a race ID
  { element: "t0-race-new", matcher: regexRoute(/^\/race\/new\/?$/, []) },
  { element: "t0-race", matcher: regexRoute(/^\/race\/([^/]+)\/results\/(prologue|finals)\/?$/, ["id", "stage"], { tab: "results" }) },
  // Explicit race tabs first so /race/:id/:athlete matches any other 2nd segment
  {
    element: "t0-race",
    matcher: regexRoute(
      /^\/race\/([^/]+)(?:\/(results|live|startlist|info|setup|timing|debug))?\/?$/,
      ["id", "tab"],
    ),
  },
  {
    element: "t0-race",
    matcher: regexRoute(
      /^\/race\/([^/]+)\/([^/]+)\/watch\/?$/,
      ["id", "athlete"],
      { watch: "1" },
    ),
  },
  {
    element: "t0-race",
    matcher: regexRoute(/^\/race\/([^/]+)\/([^/]+)\/?$/, ["id", "athlete"]),
  },
  // Athlete profile routes (validated ID vs name fallback)
  {
    element: "t0-athlete-profile",
    matcher: regexRoute(
      /^\/athlete\/name\/([^/]+)\/?$/,
      ["name"],
      {},
      { name: (raw) => decodeURIComponent(raw.replace(/\+/g, " ")) },
    ),
  },
  {
    element: "t0-athlete-profile",
    matcher: regexRoute(/^\/athlete\/([^/]+)\/?$/, ["id"]),
  },
  // Legacy standalone paths route into t0-race so raceContext is always provided
  {
    element: "t0-race",
    matcher: regexRoute(/^\/startlist\/([^/]+)\/?$/, ["id"], { tab: "startlist" }),
  },
  {
    element: "t0-race",
    matcher: regexRoute(/^\/live\/([^/]+)\/?$/, ["id"], { tab: "live" }),
  },
  {
    element: "t0-race",
    matcher: regexRoute(/^\/result\/([^/]+)\/?$/, ["id"], { tab: "results" }),
  },
];
