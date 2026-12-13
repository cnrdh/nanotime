customElements.define(
  "t0-logo",
  class extends HTMLElement {
    connectedCallback() {
      this.innerHTML = headerHtml(this.getAttribute("size") ?? "sm");
    }
  },
);

const headerHtml = (size = "sm") => {
  const isLg = size === "lg";
  const fontSize = isLg ? "clamp(1.85rem, 4.5vw, 2.5rem)" : "28px";
  const tracking = isLg ? "-1.5px" : "-1px";
  const weight = isLg ? "750" : "750";

  return `<header style="display: grid; align-items: center;">
<nav style="display: grid; align-items: center;">
  <a
    href="/"
    style="display: grid; align-items: center; font-size: ${fontSize}; font-weight: ${weight}; letter-spacing: ${tracking}; text-decoration: none; line-height: 1;"
  >
    <span class="t0-title-gradient t0-logo-wordmark">nanotime</span>
  </a>
</nav>
</header>`;
};
