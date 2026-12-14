import { html, svg, type TemplateResult } from "lit";
import { countryFromIoc } from "../helpers/country.ts";

/**
 * Vector SVG medal for podium ranks (1, 2, 3) so PDF/print and every OS render
 * crisp colored vector medals instead of monochrome emoji outlines.
 */
export const medalIcon = (
  rank: number | null | undefined,
): TemplateResult | null => {
  if (rank !== 1 && rank !== 2 && rank !== 3) return null;
  const palette = rank === 1
    ? { fill: "#fbbf24", rim: "#b45309", inner: "#fef3c7", text: "#78350f" }
    : rank === 2
    ? { fill: "#cbd5e1", rim: "#475569", inner: "#f8fafc", text: "#1e293b" }
    : { fill: "#d97706", rim: "#7c2d12", inner: "#ffedd5", text: "#431407" };

  return html`<svg
    class="t0-medal-svg"
    viewBox="0 0 20 20"
    width="18"
    height="18"
    aria-hidden="true"
  >
    <polygon points="5.5,1 9.5,1 11.2,7.2 7.8,7.2" fill="#2563eb" />
    <polygon points="14.5,1 10.5,1 8.8,7.2 12.2,7.2" fill="#dc2626" />
    <circle cx="10" cy="12.5" r="6.4" fill="${palette.fill}" stroke="${palette.rim}" stroke-width="1" />
    <circle cx="10" cy="12.5" r="4.8" fill="none" stroke="${palette.inner}" stroke-width="0.7" />
    <text
      x="10"
      y="15.3"
      text-anchor="middle"
      font-size="8.2"
      font-weight="800"
      font-family="system-ui, -apple-system, sans-serif"
      fill="${palette.text}"
    >${rank}</text>
  </svg>`;
};

const hTri = (c1: string, c2: string, c3: string) =>
  svg`
    <rect width="18" height="4" y="0" fill="${c1}" />
    <rect width="18" height="4" y="4" fill="${c2}" />
    <rect width="18" height="4" y="8" fill="${c3}" />
  `;

const vTri = (c1: string, c2: string, c3: string) =>
  svg`
    <rect width="6" height="12" x="0" fill="${c1}" />
    <rect width="6" height="12" x="6" fill="${c2}" />
    <rect width="6" height="12" x="12" fill="${c3}" />
  `;

const nordicCross = (
  bg: string,
  cross: string,
  outer?: string,
) =>
  svg`
    <rect width="18" height="12" fill="${bg}" />
    ${outer
      ? svg`
        <rect x="4.5" y="0" width="3.6" height="12" fill="${outer}" />
        <rect x="0" y="4.2" width="18" height="3.6" fill="${outer}" />
      `
      : null}
    <rect x="5.4" y="0" width="1.8" height="12" fill="${cross}" />
    <rect x="0" y="5.1" width="18" height="1.8" fill="${cross}" />
  `;

const FLAG_SHAPES: Record<string, () => ReturnType<typeof svg>> = {
  NO: () => nordicCross("#ba0c2f", "#00205b", "#ffffff"),
  SE: () => nordicCross("#006aa7", "#fecc02"),
  FI: () => nordicCross("#ffffff", "#003580"),
  DK: () => nordicCross("#c8102e", "#ffffff"),
  IS: () => nordicCross("#02529c", "#dc1e35", "#ffffff"),

  DE: () => hTri("#111111", "#dd0000", "#ffce00"),
  AT: () => hTri("#ed2939", "#ffffff", "#ed2939"),
  NL: () => hTri("#ae1c28", "#ffffff", "#21468b"),
  LU: () => hTri("#ea141d", "#ffffff", "#51adff"),
  EE: () => hTri("#0072ce", "#111111", "#ffffff"),
  LT: () => hTri("#fdb913", "#006a44", "#c1272d"),
  BG: () => hTri("#ffffff", "#00966e", "#d62612"),
  HU: () => hTri("#ce2939", "#ffffff", "#477050"),
  RU: () => hTri("#ffffff", "#0039a6", "#d52b1e"),
  SI: () => hTri("#ffffff", "#005da4", "#ed1c24"),
  SK: () => hTri("#ffffff", "#0b4ea2", "#ee1c25"),
  HR: () => hTri("#ff0000", "#ffffff", "#171796"),
  RS: () => hTri("#c6363c", "#0c4076", "#ffffff"),
  LV: () =>
    svg`
      <rect width="18" height="12" fill="#9e3039" />
      <rect width="18" height="2.4" y="4.8" fill="#ffffff" />
    `,
  ES: () =>
    svg`
      <rect width="18" height="3" y="0" fill="#aa151b" />
      <rect width="18" height="6" y="3" fill="#f1bf00" />
      <rect width="18" height="3" y="9" fill="#aa151b" />
    `,

  FR: () => vTri("#002395", "#ffffff", "#ed2939"),
  IT: () => vTri("#009246", "#ffffff", "#ce2b37"),
  BE: () => vTri("#111111", "#fdda24", "#ef3340"),
  IE: () => vTri("#169b62", "#ffffff", "#ff883e"),
  RO: () => vTri("#002b7f", "#fcd116", "#ce1126"),
  AD: () => vTri("#10069f", "#fedd00", "#d50032"),

  PL: () =>
    svg`
      <rect width="18" height="6" y="0" fill="#ffffff" />
      <rect width="18" height="6" y="6" fill="#dc143c" />
    `,
  UA: () =>
    svg`
      <rect width="18" height="6" y="0" fill="#0057b7" />
      <rect width="18" height="6" y="6" fill="#ffd700" />
    `,
  CZ: () =>
    svg`
      <rect width="18" height="6" y="0" fill="#ffffff" />
      <rect width="18" height="6" y="6" fill="#d7141a" />
      <polygon points="0,0 8.5,6 0,12" fill="#11457e" />
    `,
  CH: () =>
    svg`
      <rect width="18" height="12" fill="#d52b1e" />
      <rect x="7.6" y="2.6" width="2.8" height="6.8" fill="#ffffff" />
      <rect x="5.6" y="4.6" width="6.8" height="2.8" fill="#ffffff" />
    `,
  JP: () =>
    svg`
      <rect width="18" height="12" fill="#ffffff" />
      <circle cx="9" cy="6" r="3.4" fill="#bc002d" />
    `,
  CA: () =>
    svg`
      <rect width="4.5" height="12" x="0" fill="#d80621" />
      <rect width="9" height="12" x="4.5" fill="#ffffff" />
      <rect width="4.5" height="12" x="13.5" fill="#d80621" />
      <polygon points="9,2.8 10.1,5.3 11.8,4.8 11,7 12,7.8 9.6,8 9.6,9.5 8.4,9.5 8.4,8 6,7.8 7,7 6.2,4.8 7.9,5.3" fill="#d80621" />
    `,
  US: () =>
    svg`
      <rect width="18" height="12" fill="#b22234" />
      <rect width="18" height="1" y="1" fill="#ffffff" />
      <rect width="18" height="1" y="3" fill="#ffffff" />
      <rect width="18" height="1" y="5" fill="#ffffff" />
      <rect width="18" height="1" y="7" fill="#ffffff" />
      <rect width="18" height="1" y="9" fill="#ffffff" />
      <rect width="18" height="1" y="11" fill="#ffffff" />
      <rect width="8" height="6.5" fill="#3c3b6e" />
    `,
  GB: () =>
    svg`
      <rect width="18" height="12" fill="#012169" />
      <path d="M0,0 L18,12 M18,0 L0,12" stroke="#ffffff" stroke-width="2.4" />
      <path d="M0,0 L18,12 M18,0 L0,12" stroke="#c8102e" stroke-width="1.1" />
      <rect x="7.2" y="0" width="3.6" height="12" fill="#ffffff" />
      <rect x="0" y="4.2" width="18" height="3.6" fill="#ffffff" />
      <rect x="8" y="0" width="2" height="12" fill="#c8102e" />
      <rect x="0" y="5" width="18" height="2" fill="#c8102e" />
    `,
  CN: () =>
    svg`
      <rect width="18" height="12" fill="#de2910" />
      <circle cx="4.2" cy="4" r="1.5" fill="#ffde00" />
    `,
  KR: () =>
    svg`
      <rect width="18" height="12" fill="#ffffff" />
      <circle cx="9" cy="6" r="3" fill="#cd2e3a" />
      <path d="M6,6 A3,3 0 0,0 12,6 A1.5,1.5 0 0,0 9,6 A1.5,1.5 0 0,1 6,6 Z" fill="#0047a0" />
    `,
  KZ: () =>
    svg`
      <rect width="18" height="12" fill="#00afca" />
      <circle cx="9" cy="6" r="2.5" fill="#fec50c" />
    `,
  AU: () =>
    svg`
      <rect width="18" height="12" fill="#00008b" />
      <rect width="8" height="6" fill="#012169" />
      <rect x="3.2" y="0" width="1.6" height="6" fill="#ffffff" />
      <rect x="0" y="2.2" width="8" height="1.6" fill="#ffffff" />
      <rect x="3.6" y="0" width="0.8" height="6" fill="#c8102e" />
      <rect x="0" y="2.6" width="8" height="0.8" fill="#c8102e" />
      <circle cx="13.5" cy="4" r="0.8" fill="#ffffff" />
      <circle cx="15" cy="6.5" r="0.7" fill="#ffffff" />
      <circle cx="13" cy="8.5" r="0.8" fill="#ffffff" />
    `,
  NZ: () =>
    svg`
      <rect width="18" height="12" fill="#00247d" />
      <rect width="8" height="6" fill="#012169" />
      <rect x="3.2" y="0" width="1.6" height="6" fill="#ffffff" />
      <rect x="0" y="2.2" width="8" height="1.6" fill="#ffffff" />
      <rect x="3.6" y="0" width="0.8" height="6" fill="#cc142b" />
      <rect x="0" y="2.6" width="8" height="0.8" fill="#cc142b" />
      <circle cx="13.5" cy="3.8" r="0.75" fill="#cc142b" stroke="#ffffff" stroke-width="0.35" />
      <circle cx="15" cy="6.2" r="0.75" fill="#cc142b" stroke="#ffffff" stroke-width="0.35" />
      <circle cx="13.5" cy="8.8" r="0.85" fill="#cc142b" stroke="#ffffff" stroke-width="0.35" />
    `,
  PT: () =>
    svg`
      <rect width="7" height="12" x="0" fill="#006600" />
      <rect width="11" height="12" x="7" fill="#ff0000" />
      <circle cx="7" cy="6" r="2.2" fill="#ffff00" />
    `,
  GR: () =>
    svg`
      <rect width="18" height="12" fill="#0d5eaf" />
      <rect width="18" height="1.33" y="1.33" fill="#ffffff" />
      <rect width="18" height="1.33" y="4" fill="#ffffff" />
      <rect width="18" height="1.33" y="6.66" fill="#ffffff" />
      <rect width="18" height="1.33" y="9.33" fill="#ffffff" />
      <rect width="6.6" height="6.6" fill="#0d5eaf" />
      <rect x="2.6" y="0" width="1.4" height="6.6" fill="#ffffff" />
      <rect x="0" y="2.6" width="6.6" height="1.4" fill="#ffffff" />
    `,
  TR: () =>
    svg`
      <rect width="18" height="12" fill="#e30a17" />
      <circle cx="7.2" cy="6" r="2.8" fill="#ffffff" />
      <circle cx="8" cy="6" r="2.2" fill="#e30a17" />
      <circle cx="10.8" cy="6" r="0.9" fill="#ffffff" />
    `,
  BY: () =>
    svg`
      <rect width="18" height="8" y="0" fill="#c8313e" />
      <rect width="18" height="4" y="8" fill="#4aa657" />
      <rect width="2.4" height="12" x="0" fill="#ffffff" />
    `,
  LI: () =>
    svg`
      <rect width="18" height="6" y="0" fill="#002b7f" />
      <rect width="18" height="6" y="6" fill="#ce1126" />
    `,
};

/**
 * Vector SVG flag for IOC / ISO2 country codes so PDF/print and Windows render
 * crisp colored flags instead of monochrome emoji outlines or letter pairs.
 */
export const flagIcon = (
  code: string | undefined,
): TemplateResult | null => {
  if (!code?.trim()) return null;
  const iso2 = countryFromIoc(code);
  const draw = FLAG_SHAPES[iso2];
  if (!draw) {
    return html`<span class="t0-flag-code mono">${code.trim().toUpperCase()}</span>`;
  }
  return html`<svg
    class="t0-flag-svg"
    viewBox="0 0 18 12"
    width="15"
    height="10"
    aria-hidden="true"
  >
    ${draw()}
    <rect
      x="0.3"
      y="0.3"
      width="17.4"
      height="11.4"
      fill="none"
      stroke="#888888"
      stroke-opacity="0.35"
      stroke-width="0.6"
    />
  </svg>`;
};
