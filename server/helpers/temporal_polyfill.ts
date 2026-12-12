import { Temporal as PolyfillTemporal } from "temporal-polyfill";

if (typeof (globalThis as { Temporal?: unknown }).Temporal === "undefined") {
  (globalThis as { Temporal?: unknown }).Temporal = PolyfillTemporal;
}
