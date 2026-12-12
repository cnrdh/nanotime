import { DenoKvStorage } from "../storage/deno_kv.ts";
import { SqliteStorage } from "../storage/sqlite.ts";
import { emitTimers } from "../kv/emit.ts";

const sqlitePath = Deno.args[0] || "./t0.db";

const kv = await DenoKvStorage.open();
const sqlite = new SqliteStorage(sqlitePath);

try {
  const races = await kv.listRaces({ limit: 500 });
  let totalAthletes = 0;
  let totalSignals = 0;
  let totalGates = 0;
  let totalResults = 0;
  let totalIncidents = 0;
  let totalCheckpoints = 0;

  for (const race of races) {
    await sqlite.saveRace(race);

    const athletes = await kv.listRaceAthletes(race.id);
    if (athletes.length > 0) {
      await sqlite.saveRaceAthletes(race.id, athletes);
      totalAthletes += athletes.length;
    }

    const signals = await kv.listRaceTagSignals(race.id);
    for (const sig of signals) {
      await sqlite.saveRaceTagSignal(sig);
      totalSignals++;
    }

    const gates = await kv.listRaceGateSignals(race.id);
    for (const gate of gates) {
      await sqlite.saveRaceGateSignal(gate);
      totalGates++;
    }

    const results = await kv.listRaceResults(race.id);
    for (const res of results) {
      await sqlite.saveRaceResult(res);
      totalResults++;
    }

    const fromZdt = Temporal.ZonedDateTime.from(race.active.from);
    const { year, month, day } = fromZdt;
    for (const timer of emitTimers(race.timers)) {
      const incidents = await kv.listIncidentsOfDay({
        serial: timer.serial,
        year,
        month,
        day,
      });
      for (const inc of incidents) {
        await sqlite.saveIncident({
          Id: inc.id,
          UnitId: inc.unitId,
          ServerTimeStamp: inc.serverTimeStamp,
          OriginalMessage: inc.originalMessage,
          MessageType: inc.messageType,
          IncidentNumber: inc.incidentNumber,
          PostCode: inc.postCode,
          IncidentTimeStamp: inc.incidentTimeStamp ?? "",
          ...(inc.transponderNumber !== undefined
            ? { TransponderNumber: inc.transponderNumber }
            : {}),
        });
        totalIncidents++;
      }

      const cp = await kv.getPollCheckpoint(timer.serial);
      if (cp) {
        await sqlite.savePollCheckpoint(cp);
        totalCheckpoints++;
      }
    }
  }

  console.log(
    JSON.stringify({
      event: "migrated_kv_to_sqlite",
      sqlitePath,
      races: races.length,
      athletes: totalAthletes,
      tagSignals: totalSignals,
      gateSignals: totalGates,
      results: totalResults,
      incidents: totalIncidents,
      checkpoints: totalCheckpoints,
    }),
  );
} finally {
  await kv.close();
  await sqlite.close();
}
