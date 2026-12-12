// import { type Context } from "@hono/hono";
// import { kv } from "../kv/kv.ts";
// import { getRaceAthlete } from "../kv/athlete.ts";
// import { timingFromPasses } from "../kv/pass.ts";
// import { getRace } from "../kv/race.ts";
// export const getAthleteHandler = async (c: Context) => {
//   const raceid = c.req.param("id");
//   const athleteid = c.req.param("athlete");

//   const athlete = await getRaceAthlete(raceid, athleteid);
//   const race = await getRace(raceid);

//   const competition = race.groups.find(({ name }) =>
//     name === athlete.get("group")
//   );
//   const track = race?.tracks.find(({ id }) => competition.track === id);

//   const timing = (await Array.fromAsync(
//     kv.list({ prefix: ["pass", raceid, athleteid] }),
//   )).map((
//     { key, value },
//   ) => (timingFromPasses({
//     athlete,
//     timer: key.at(-1),
//     _passes: value,
//     rounds: competition.rounds,
//   })));

//   return c.json({
//     athlete: Object.fromEntries(athlete),
//     competition,
//     track,
//     timing,
//   });
// };
