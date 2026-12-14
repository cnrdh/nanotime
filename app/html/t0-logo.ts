interface LogoProps {
  size: "sm" | "lg";
  href: string;
  name: string;
}

interface LogoElement {
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
}

const getLogoProps = (elmt: LogoElement) => {
  const name = "nanotime";
  const size = elmt.getAttribute("size") === "lg" ? "lg" : "sm";
  const href = elmt.hasAttribute("href") ? elmt.getAttribute("href")! : "/";
  return { size, href, name } satisfies LogoProps;
};

const headerHtml = ({ size, href, name }: LogoProps) => {
  const isLg = size === "lg";
  const fontSize = isLg ? "clamp(1.85rem, 4.5vw, 2.5rem)" : "28px";
  const tracking = isLg ? "-1.5px" : "-1px";
  const weight = isLg ? "750" : "750";

  return `<header style="display: grid; align-items: center;">
<nav style="display: grid; align-items: center;">
  <a
    href="${href}"
    style="display: grid; align-items: center; font-size: ${fontSize}; font-weight: ${weight}; letter-spacing: ${tracking}; text-decoration: none; line-height: 1;"
  >
    <span class="t0-title-gradient t0-logo-wordmark">${name}</span>
  </a>
</nav>
</header>`;
};

customElements.define(
  "t0-logo",
  class extends HTMLElement {
    connectedCallback() {
      this.innerHTML = headerHtml(getLogoProps(this));
    }
  },
);
