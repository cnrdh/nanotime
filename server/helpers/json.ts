const jsonReplacer = (_: string | undefined, v: unknown) => {
  if (v instanceof Map || v instanceof Set) {
    return [...v];
  } else {
    return typeof v === "bigint" ? v.toString() : v;
  }
};
export const stringify = (obj: object) => JSON.stringify(obj, jsonReplacer);

export const ndjson = (
  o: unknown,
  log: (line: string) => void = console.log,
) => log(stringify(o as object));
