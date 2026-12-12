import { create, getV, setKv } from "./kv.ts";
import { genId } from "../helpers/id.ts";

const k0 = "org";

export const getOrg = async (id: string) => await getV<Org>([k0, id]);

export const createOrg = async (
  org: Org | OrgMinimal,
) => {
  const id: string = "id" in org ? org.id as string : genId();
  const res = await create([k0, id], org);
  return (res.ok === true) ? await getOrg(id) : false;
};

export const deleteOrg = async (id: string) => {
  const maybe = await getOrg(id);
  await kv.delete([k0, id]);
  return { deleted: maybe };
};

export const saveOrg = async (
  org: Org | OrgMinimal,
) => {
  const id: string = "id" in org ? org.id as string : genId();
  return await setKv([k0, id], org);
};

// if (import.meta.main && Deno.args.length > 0) {
//   const [file] = Deno.args;
//   const org = JSON.parse(await Deno.readTextFile(file));
//   const res = await saveOrg(org);
//   console.warn(res);
// }
