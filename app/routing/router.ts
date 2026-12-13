import type { RouteMatcher } from "./routes.ts";

const _routes = new Map<string, RouteMatcher>();

export const componentFactory = (
  name: string,
  props: Iterable<string, unknown>,
  attrs?: Iterable<string, string>,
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
export const setRoutes = (routes: Map<string, RouteMatcher>) => {
  for (const [path, pattern] of routes) {
    _routes.set(path, pattern);
  }
};
export const findRoute = (url: URL) => {
  for (const [element, urlpattern] of _routes) {
    const match = urlpattern.exec(url);
    if (match) {
      const { pathname: { input, groups } } = match;
      const params = { origin: url.origin, ...groups };
      return { element, route: input, params };
    }
  }
};

export const componentForUrl = (url: URL) => {
  const match = findRoute(url);
  if (match) {
    const { element, params } = match;
    const props = Object.entries(params).filter(([, v]) => v !== undefined);
    const component = componentFactory(
      element as keyof HTMLElementTagNameMap,
      props,
    );
    return component;
  }
};
