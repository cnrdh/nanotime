import { toggleClass } from "./dom.ts";

export const initTheming = (document: Document) => {
  const root = document.documentElement;
  const key = "color-scheme";
  const stored = localStorage.getItem(key);
  const match = matchMedia("(prefers-color-scheme: light)");

  match.addEventListener("change", () => toggleClass("dark", root));
  document.addEventListener("basecoat:theme", () => {
    const toggledScheme = root.classList.contains("dark") ? "light" : "dark";
    localStorage.setItem(key, toggledScheme);
    toggleClass("dark", root);
  });
  const wantsLight = stored === "light" ? true : match?.matches ?? false;
  if (wantsLight) {
    toggleClass("dark", root);
  }
  return { colorScheme: wantsLight ? "light" : "dark" };
};
