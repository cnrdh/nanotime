export interface RouteMatcher {
  exec(url: URL): { pathname: { input: string; groups: Record<string, string | undefined> } } | null;
}

const regexRoute = (
  regex: RegExp,
  groupNames: readonly string[],
): RouteMatcher => ({
  exec(url: URL) {
    const m = regex.exec(url.pathname);
    if (!m) return null;
    const groups: Record<string, string | undefined> = {};
    for (let i = 0; i < groupNames.length; i++) {
      const raw = m[i + 1];
      groups[groupNames[i]] = raw !== undefined ? decodeURIComponent(raw) : undefined;
    }
    return { pathname: { input: url.pathname, groups } };
  },
});

export const routes = new Map<string, RouteMatcher>([
  ["t0-home", regexRoute(/^\/$/, [])],
  ["t0-race", regexRoute(/^\/race\/([^/]+)(?:\/([^/]+))?\/?$/, ["id", "tab"])],
  ["t0-startlist", regexRoute(/^\/startlist\/([^/]+)\/?$/, ["id"])],
  ["t0-live", regexRoute(/^\/live\/([^/]+)\/?$/, ["id"])],
  ["t0-result", regexRoute(/^\/result\/([^/]+)\/?$/, ["id"])],
]);
