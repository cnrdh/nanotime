export const routes = new Map([
  ["t0-home", new URLPattern({ pathname: "/" })],
  ["t0-race", new URLPattern({ pathname: "/race/:id{/:tab}?" })],
  ["t0-startlist", new URLPattern({ pathname: "/startlist/:id" })],
  ["t0-live", new URLPattern({ pathname: "/live/:id" })],
  ["t0-result", new URLPattern({ pathname: "/result/:id" })],
]);
