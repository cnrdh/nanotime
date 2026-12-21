export function foldDiacritics(input: string): string {
  if (!input) return "";
  return input
    .replace(/ø/g, "o")
    .replace(/Ø/g, "O")
    .replace(/ö/g, "o")
    .replace(/Ö/g, "O")
    .replace(/æ/g, "ae")
    .replace(/Æ/g, "AE")
    .replace(/ä/g, "ae")
    .replace(/Ä/g, "AE")
    .replace(/å/g, "a")
    .replace(/Å/g, "A")
    .replace(/ß/g, "ss")
    .replace(/ð/g, "d")
    .replace(/Ð/g, "D")
    .replace(/þ/g, "th")
    .replace(/Þ/g, "TH")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

export function normalizeAthleteName(gn: string, fn = ""): string {
  return [gn, fn]
    .filter((part) => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function normalizeClub(club?: string | null): string {
  if (!club || typeof club !== "string") return "";
  return foldDiacritics(club)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractBirthYear(starter: {
  year?: number | null;
  born?: string | null;
}): number | undefined {
  if (
    typeof starter.year === "number" &&
    Number.isInteger(starter.year) &&
    starter.year >= 1850 &&
    starter.year <= 2100
  ) {
    return starter.year;
  }
  if (typeof starter.born === "string") {
    const m = starter.born.trim().match(
      /(?:^|\D)((?:18|19|20)\d{2}|2100)(?:\D|$)/,
    );
    if (m) {
      const y = Number(m[1]);
      if (Number.isInteger(y) && y >= 1850 && y <= 2100) {
        return y;
      }
    }
  }
  return undefined;
}

export function normalizeGender(gender?: string | null): "f" | "m" | undefined {
  if (typeof gender !== "string") return undefined;
  const g = gender.trim().toLowerCase();
  switch (g) {
    case "f":
    case "k":
    case "w":
    case "female":
    case "woman":
    case "kvinner":
    case "jenter":
    case "damer":
      return "f";
    case "m":
    case "male":
    case "man":
    case "menn":
    case "gutter":
    case "herrer":
      return "m";
    default:
      return undefined;
  }
}

function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;

  const matchDist = Math.max(0, Math.floor(Math.max(lenA, lenB) / 2) - 1);
  const aMatches = new Uint8Array(lenA);
  const bMatches = new Uint8Array(lenB);

  let matches = 0;
  for (let i = 0; i < lenA; i++) {
    const start = Math.max(0, i - matchDist);
    const end = Math.min(i + matchDist + 1, lenB);
    for (let j = start; j < end; j++) {
      if (bMatches[j] || a[i] !== b[j]) continue;
      aMatches[i] = 1;
      bMatches[j] = 1;
      matches++;
      break;
    }
  }

  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < lenA; i++) {
    if (!aMatches[i]) continue;
    while (!bMatches[k]) k++;
    if (a[i] !== b[k]) transpositions++;
    k++;
  }

  const jaro =
    (matches / lenA + matches / lenB + (matches - transpositions / 2) / matches) /
    3;

  let prefix = 0;
  const maxPrefix = Math.min(4, lenA, lenB);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) {
    prefix++;
  }

  return jaro + prefix * 0.1 * (1 - jaro);
}

function normalizedLevenshtein(a: string, b: string): number {
  if (a === b) return 1;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;

  let prev = new Array<number>(lenB + 1);
  let curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  const dist = prev[lenB];
  return 1 - dist / Math.max(lenA, lenB);
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  if (b.startsWith(a) || a.startsWith(b)) {
    const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
    return Math.max(0.75, 0.7 + 0.3 * ratio);
  }
  return Math.max(jaroWinkler(a, b), normalizedLevenshtein(a, b));
}

function tokenizeFolded(folded: string): string[] {
  return folded
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function scoreTokenSets(qTokens: string[], cTokens: string[]): number {
  if (qTokens.length === 0 || cTokens.length === 0) return 0;

  let qSum = 0;
  for (const qt of qTokens) {
    let best = 0;
    for (const ct of cTokens) {
      const s = tokenSimilarity(qt, ct);
      if (s > best) best = s;
    }
    qSum += best;
  }
  const qCover = qSum / qTokens.length;

  let cSum = 0;
  for (const ct of cTokens) {
    let best = 0;
    for (const qt of qTokens) {
      const s = tokenSimilarity(qt, ct);
      if (s > best) best = s;
    }
    cSum += best;
  }
  const cCover = cSum / cTokens.length;

  // Ordered token prefix match bonus (e.g. "birk h" -> "birk helgeland")
  let orderedPrefix = 0;
  if (qTokens.length <= cTokens.length) {
    let sum = 0;
    let allPrefix = true;
    for (let i = 0; i < qTokens.length; i++) {
      const qt = qTokens[i];
      const ct = cTokens[i];
      if (ct.startsWith(qt)) {
        sum += 0.8 + 0.2 * (qt.length / ct.length);
      } else {
        allPrefix = false;
        sum += tokenSimilarity(qt, ct);
      }
    }
    if (allPrefix) {
      orderedPrefix = (sum / qTokens.length) * (0.85 + 0.15 * (qTokens.length / cTokens.length));
    }
  }

  // Sorted token string comparison (handles "Helgeland Birk" vs "Birk Helgeland")
  const qSorted = [...qTokens].sort().join(" ");
  const cSorted = [...cTokens].sort().join(" ");
  const sortedSim = qSorted === cSorted
    ? 0.96
    : Math.max(jaroWinkler(qSorted, cSorted), normalizedLevenshtein(qSorted, cSorted));

  // Harmonic-like blend favoring query coverage when candidate has extra middle names
  const coverBlend = qCover > 0 && cCover > 0
    ? (0.65 * qCover + 0.35 * cCover)
    : 0;

  return Math.max(coverBlend, orderedPrefix, sortedSim * 0.97);
}

export function scoreAthleteNameSimilarity(
  queryName: string,
  candidateName: string,
): number {
  const qNorm = normalizeAthleteName(queryName);
  const cNorm = normalizeAthleteName(candidateName);
  if (!qNorm || !cNorm) return 0;
  if (qNorm === cNorm) return 1.0;

  const qFold = foldDiacritics(qNorm);
  const cFold = foldDiacritics(cNorm);
  if (qFold === cFold) return 0.98;

  const fullJaro = jaroWinkler(qFold, cFold);
  const fullLev = normalizedLevenshtein(qFold, cFold);

  const qTokens = tokenizeFolded(qFold);
  const cTokens = tokenizeFolded(cFold);
  const tokenScore = scoreTokenSets(qTokens, cTokens);

  // Substring boost if one full folded name appears inside the other
  const containsBoost =
    cFold.includes(qFold) || qFold.includes(cFold)
      ? 0.85 + 0.12 * (Math.min(qFold.length, cFold.length) / Math.max(qFold.length, cFold.length))
      : 0;

  const combined = Math.max(
    tokenScore,
    fullJaro * 0.96,
    fullLev * 0.97,
    containsBoost,
  );

  return Math.min(0.97, Math.max(0, Math.round(combined * 10000) / 10000));
}

export function rankCandidateAthletes<
  T extends { canonicalName: string; raceCount?: number },
>(
  queryName: string,
  candidates: T[],
  limit = 25,
): Array<T & { score: number }> {
  const scored = candidates.map((candidate) => ({
    ...candidate,
    score: scoreAthleteNameSimilarity(queryName, candidate.canonicalName),
  }));

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const rcDiff = (b.raceCount ?? 0) - (a.raceCount ?? 0);
    if (rcDiff !== 0) return rcDiff;
    return a.canonicalName.localeCompare(b.canonicalName);
  });

  if (limit >= 0) {
    return scored.slice(0, limit);
  }
  return scored;
}
