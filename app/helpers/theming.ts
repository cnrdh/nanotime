const STORAGE_KEY = "color-scheme";

const readStoredScheme = (): "light" | "dark" | null => {
  try {
    const val = globalThis.localStorage?.getItem(STORAGE_KEY);
    return val === "light" || val === "dark" ? val : null;
  } catch {
    return null;
  }
};

const writeStoredScheme = (scheme: "light" | "dark"): void => {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, scheme);
  } catch {
    // Ignore storage errors in private browsing / blocked storage modes.
  }
};

export const initTheming = (document: Document) => {
  const root = document.documentElement;
  const stored = readStoredScheme();
  const match = typeof globalThis.matchMedia === "function"
    ? globalThis.matchMedia("(prefers-color-scheme: light)")
    : null;

  match?.addEventListener?.("change", (e) => {
    if (readStoredScheme() !== null) return;
    root.classList.toggle("dark", !e.matches);
  });

  document.addEventListener("basecoat:theme", () => {
    const nextScheme = root.classList.contains("dark") ? "light" : "dark";
    writeStoredScheme(nextScheme);
    root.classList.toggle("dark", nextScheme === "dark");
  });

  const wantsLight = stored !== null
    ? stored === "light"
    : (match?.matches ?? false);
  root.classList.toggle("dark", !wantsLight);
  return { colorScheme: wantsLight ? "light" : "dark" };
};
