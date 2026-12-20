interface LogoProps {
  size: "sm" | "lg";
  href: string;
  name: string;
}

interface LogoElement {
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
}

const safeLogoHref = (raw: string | null): string => {
  const value = (raw ?? "/").trim();
  if (!value) return "/";
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    // ignore invalid URL
  }
  return "/";
};

const getLogoProps = (elmt: LogoElement) => {
  const name = "nanotime";
  const size = elmt.getAttribute("size") === "lg" ? "lg" : "sm";
  const href = elmt.hasAttribute("href") ? safeLogoHref(elmt.getAttribute("href")) : "/";
  return { size, href, name } satisfies LogoProps;
};

const renderLogoDom = (host: HTMLElement, { size, href, name }: LogoProps) => {
  const isLg = size === "lg";
  const header = document.createElement("header");
  header.style.display = "grid";
  header.style.alignItems = "center";

  const nav = document.createElement("nav");
  nav.style.display = "grid";
  nav.style.alignItems = "center";

  const link = document.createElement("a");
  link.setAttribute("href", href);
  link.style.display = "grid";
  link.style.alignItems = "center";
  link.style.fontSize = isLg ? "clamp(1.85rem, 4.5vw, 2.5rem)" : "28px";
  link.style.fontWeight = "750";
  link.style.letterSpacing = isLg ? "-1.5px" : "-1px";
  link.style.textDecoration = "none";
  link.style.lineHeight = "1";

  const span = document.createElement("span");
  span.className = "t0-title-gradient t0-logo-wordmark";
  span.textContent = name;

  link.appendChild(span);
  nav.appendChild(link);
  header.appendChild(nav);
  host.replaceChildren(header);
};

customElements.define(
  "t0-logo",
  class extends HTMLElement {
    connectedCallback() {
      renderLogoDom(this, getLogoProps(this));
    }
  },
);
