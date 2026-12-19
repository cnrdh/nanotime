import { routes, type RouteSpec } from "./routes.ts";

// Ready before n0-app upgrades existing elements and starts initial prefetches.
const _routes: RouteSpec[] = [...routes];

export const componentFactory = (
  name: string,
  props: Iterable<[string, unknown]>,
  attrs?: Iterable<[string, string]>,
) => {
  const component = document.createElement(name);
  if (props) {
    for (const [x, y] of props) {
      (component as unknown as Record<string, unknown>)[x] = y;
      if (typeof y === "string") {
        component.setAttribute(x, y);
      }
    }
  }
  if (attrs) {
    for (const [k, v] of attrs) {
      if (!component.hasAttribute(k)) {
        component.setAttribute(k, v);
      }
    }
  }
  return component;
};

export const setRoutes = (routes: readonly RouteSpec[]) => {
  _routes.length = 0;
  _routes.push(...routes);
};

export interface MatchedRoute {
  element: string;
  route: string;
  params: Record<string, string | undefined>;
}

export const findRoute = (url: URL): MatchedRoute | undefined => {
  for (const { element, matcher } of _routes) {
    const match = matcher.exec(url);
    if (match) {
      const { pathname: { input, groups } } = match;
      const params: Record<string, string | undefined> = {
        origin: url.origin,
        ...groups,
      };
      return { element, route: input, params };
    }
  }
  return undefined;
};

export const componentForUrl = (url: URL) => {
  const match = findRoute(url);
  if (match) {
    const { element, params } = match;
    const props = Object.entries(params).filter(([, v]) => v !== undefined);
    return componentFactory(element, props);
  }
  return undefined;
};
