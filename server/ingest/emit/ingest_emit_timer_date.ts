import { ingestEmitTimerIncidents } from "./ingest_emit_text.ts";

if (import.meta.main) {
  const [_serial, _date, _dur] = Deno.args;
  if (_serial) {
    const serial = Number(_serial);
    const from = _date ? Temporal.PlainDateTime.from(_date) : undefined;
    const dur = _dur ?? "P1D";
    const until = from?.add(dur);

    await ingestEmitTimerIncidents({ serial, from, until });

    // const emit = parseEmitText(OriginalMessage);
    // const ts = timeSignalFromEmit(emit, "Europe/Oslo");
    // console.warn(ts);
  }
}
