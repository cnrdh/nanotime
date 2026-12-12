export const kv = await Deno.openKv();
export const getV = async <T>(key: Deno.KvKey) => (await kv.get<T>(key))?.value;
export const setKv = (key: Deno.KvKey, value: unknown) => kv.set(key, value);
export const arrayFromPrefix = async (prefix: Deno.KvKeyPart[]) =>
  (await Array.fromAsync(kv.list({ prefix }))).map(({ value }) => value);

export const deleteKvPrefix = async (prefix: Deno.KvKey) => {
  for await (const { key } of kv.list({ prefix })) {
    await kv.delete(key);
  }
};
