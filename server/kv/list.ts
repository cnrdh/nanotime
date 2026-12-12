import { kv } from "./kv.ts";
import { ndjson } from "../helpers/json.ts";

export const listCmd = async (select: Deno.KvListSelector) => {
  for await (const { key, value } of kv.list(select)) {
    ndjson({ key, value });
  }
};

// import { TextLineStream } from "@std/streams";
// import { JsonParseStream } from "@std/json";
// async function kvRestoreCmd(filename: string) {
//   using file = await Deno.open(filename);
//   const lineStream: ReadableStream = file
//     .readable
//     .pipeThrough(new TextDecoderStream())
//     .pipeThrough(new TextLineStream())
//     .pipeThrough(new JsonParseStream());

//   for await (const { key, value } of lineStream) {
//     await kv.set(key, value);
//   }
// }

if (import.meta.main) {
  const [_select] = Deno.args;
  if (_select) {
    const select = JSON.parse(_select);
    listCmd(select);
  }
}
