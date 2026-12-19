import { html } from "lit";
import type { Starter } from "t0/server/types.ts";
import { starterTags } from "../helpers/starter_tags.ts";
import { t } from "../helpers/language.ts";
import { hasTagGuess } from "./tag_guess.ts";
import { t0Icon } from "./icon.ts";

/** Both machine results and legacy snapshots can supply tag-reading evidence. */
export interface TagReadEvidence {
  allSignals?: readonly { tag?: string; voided?: boolean }[];
  passes?: readonly { pass?: { tag?: string } }[];
  runs?: readonly { tag?: string; passes: readonly { pass?: { tag?: string } }[] }[];
}

export const tagBadge = (a: Starter, lang: string, timing?: TagReadEvidence) => {
  const tags = starterTags(a);
  if (tags.length === 0) return null;
  const guessed = hasTagGuess(a);
  const readTags = new Set([
    ...(timing?.allSignals ?? []).filter(s => !s.voided).map(s => s.tag),
    ...(timing?.passes ?? []).map(p => p.pass?.tag),
    ...(timing?.runs ?? []).flatMap(r => [r.tag, ...r.passes.map(p => p.pass?.tag)]),
  ].filter(Boolean));
  const title = [
    `Tag${tags.length > 1 ? "s" : ""}: ${tags.map(tag =>
      !guessed && readTags.has(tag) ? `${tag} (${t("common.tagRead", lang)})` : tag
    ).join(", ")}`,
    guessed ? `${t("tagGuess.shortLabel", lang)} · ${t("tagGuess.reviewHint", lang)}` : "",
  ].filter(Boolean).join(" — ");
  return html`
    <span
      class="t0-tag-badge ${guessed ? "t0-tag-badge-guessed" : tags.some(tag => readTags.has(tag)) ? "t0-tag-badge-read" : ""}"
      title="${title}" aria-label="${title}"
    >${t0Icon("tag")}</span>
  `;
};


/** Show coverage only when at least one athlete in this section has no tag. */
export const sectionTagCount = (athletes: readonly Starter[], lang: string) => {
  const tagged = athletes.filter(a => starterTags(a).length > 0).length;
  if (tagged === athletes.length) return null;
  const title = `${t("common.withTag", lang)}: ${tagged}/${athletes.length}`;
  return html`<span class="t0-section-tags" title="${title}" aria-label="${title}">
    ${t0Icon("tag")}<span data-count="tagged">${tagged}</span>
  </span>`;
};
