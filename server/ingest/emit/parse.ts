import type { EmitMessage, EmitPortMessage, EmitTagMessage } from "./types.ts";

const num = new Set(["!", "C", "M", "N", "O", "Y"]);
export const parseEmitText = (message: string) => {
  const bits = message.trim().split("\t").filter((txt) => txt.length > 0);
  const emit = Object.fromEntries(bits.map((txt) => {
    const [key, ...parts] = txt;
    const str = parts.join("");
    const val = num.has(key) ? (str.trim() === "" ? Number.NaN : Number(str)) : str;

    return [key as keyof EmitMessage, val];
  }));
  return emit.B === "M"
    ? emit as unknown as EmitTagMessage
    : emit.B === "P"
    ? emit as unknown as EmitPortMessage
    : emit as unknown as EmitMessage;
};
