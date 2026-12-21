import type { EmitIncident } from "../ingest/emit/types.ts";
import type { GateSignal, TimeSignal } from "../kv/time_signal.ts";
import type { RaceSignalEvent } from "../timing/signal_event.ts";
import type { Org, Race, SignalChunk, Starter } from "../types.ts";
import type {
  AppNotification,
  AthleteExternalBinding,
  AthleteRaceLink,
  EmitIncidentRecord,
  ExternalBindingStatus,
  GlobalAthlete,
  PollCheckpoint,
  RaceResultRecord,
  StorageBackend,
} from "./types.ts";

/**
 * Dual-write StorageBackend that mirrors every write to both primary (e.g. Deno KV)
 * and secondary (e.g. local SQLite) backends while serving reads from primary.
 */
export class DualStorage implements StorageBackend {
  #primary: StorageBackend;
  #secondary: StorageBackend;

  constructor(primary: StorageBackend, secondary: StorageBackend) {
    this.#primary = primary;
    this.#secondary = secondary;
  }

  getOrg(id: string): Promise<Org | null> {
    return this.#primary.getOrg(id);
  }

  async saveOrg(org: Org): Promise<void> {
    await Promise.all([
      this.#primary.saveOrg(org),
      this.#secondary.saveOrg(org),
    ]);
  }

  listOrgs(): Promise<Org[]> {
    return this.#primary.listOrgs();
  }

  async saveRace(race: Race): Promise<void> {
    await Promise.all([
      this.#primary.saveRace(race),
      this.#secondary.saveRace(race),
    ]);
  }

  getRace(raceId: string): Promise<Race | null> {
    return this.#primary.getRace(raceId);
  }

  listRaces(opts?: { limit?: number; reverse?: boolean }): Promise<Race[]> {
    return this.#primary.listRaces(opts);
  }

  async deleteRace(raceId: string): Promise<Race | null> {
    const [primaryDeleted] = await Promise.all([
      this.#primary.deleteRace(raceId),
      this.#secondary.deleteRace(raceId),
    ]);
    return primaryDeleted;
  }

  async saveRaceAthlete(raceId: string, starter: Starter): Promise<void> {
    await Promise.all([
      this.#primary.saveRaceAthlete(raceId, starter),
      this.#secondary.saveRaceAthlete(raceId, starter),
    ]);
  }

  async saveRaceAthletes(
    raceId: string,
    starters: Starter[],
  ): Promise<number> {
    const [count] = await Promise.all([
      this.#primary.saveRaceAthletes(raceId, starters),
      this.#secondary.saveRaceAthletes(raceId, starters),
    ]);
    return count;
  }

  getRaceAthlete(raceId: string, athleteId: string): Promise<Starter | null> {
    return this.#primary.getRaceAthlete(raceId, athleteId);
  }

  listRaceAthletes(raceId: string, athleteId?: string): Promise<Starter[]> {
    return this.#primary.listRaceAthletes(raceId, athleteId);
  }

  async deleteRaceAthlete(raceId: string, athleteId: string): Promise<boolean> {
    const [primaryDeleted] = await Promise.all([
      this.#primary.deleteRaceAthlete(raceId, athleteId),
      this.#secondary.deleteRaceAthlete(raceId, athleteId),
    ]);
    return primaryDeleted;
  }

  async saveIncident(
    incident: EmitIncident,
  ): Promise<{ inserted: boolean }> {
    const [primaryRes] = await Promise.all([
      this.#primary.saveIncident(incident),
      this.#secondary.saveIncident(incident),
    ]);
    return primaryRes;
  }

  hasIncident(
    unitId: number,
    serverTimeStamp: string,
    incidentId: number,
  ): Promise<boolean> {
    return this.#primary.hasIncident(unitId, serverTimeStamp, incidentId);
  }

  listIncidentsOfDay(params: {
    serial: number;
    year: number;
    month: number;
    day: number;
  }): Promise<EmitIncidentRecord[]> {
    return this.#primary.listIncidentsOfDay(params);
  }

  getPollCheckpoint(serial: number, scope?: string): Promise<PollCheckpoint | null> {
    return this.#primary.getPollCheckpoint(serial, scope);
  }

  async savePollCheckpoint(checkpoint: PollCheckpoint, scope?: string): Promise<void> {
    await Promise.all([
      this.#primary.savePollCheckpoint(checkpoint, scope),
      this.#secondary.savePollCheckpoint(checkpoint, scope),
    ]);
  }

  async saveRaceTagSignal(
    signal: TimeSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const [primaryRes] = await Promise.all([
      this.#primary.saveRaceTagSignal(signal),
      this.#secondary.saveRaceTagSignal(signal),
    ]);
    return primaryRes;
  }

  listRaceTagSignals(raceId: string, tag?: string): Promise<TimeSignal[]> {
    return this.#primary.listRaceTagSignals(raceId, tag);
  }

  async saveRaceGateSignal(
    signal: GateSignal & { raceId: string },
  ): Promise<{ inserted: boolean }> {
    const [primaryRes] = await Promise.all([
      this.#primary.saveRaceGateSignal(signal),
      this.#secondary.saveRaceGateSignal(signal),
    ]);
    return primaryRes;
  }

  listRaceGateSignals(raceId: string): Promise<GateSignal[]> {
    return this.#primary.listRaceGateSignals(raceId);
  }

  async updateRaceGateSignalMatch(
    raceId: string,
    timer: string,
    signalId: string,
    match: { athleteId: string; deviationNs: bigint } | null,
  ): Promise<void> {
    await Promise.all([
      this.#primary.updateRaceGateSignalMatch(raceId, timer, signalId, match),
      this.#secondary.updateRaceGateSignalMatch(raceId, timer, signalId, match),
    ]);
  }

  async saveRaceResult(result: RaceResultRecord): Promise<void> {
    await Promise.all([
      this.#primary.saveRaceResult(result),
      this.#secondary.saveRaceResult(result),
    ]);
  }

  listRaceResults(raceId: string): Promise<RaceResultRecord[]> {
    return this.#primary.listRaceResults(raceId);
  }

  getRaceSignalCursor(raceId: string): Promise<number> {
    return this.#primary.getRaceSignalCursor(raceId);
  }

  async appendRaceSignalChunk(
    raceId: string,
    chunk: Omit<SignalChunk, "seq">,
  ): Promise<SignalChunk> {
    const [primaryRes] = await Promise.all([
      this.#primary.appendRaceSignalChunk(raceId, chunk),
      this.#secondary.appendRaceSignalChunk(raceId, chunk),
    ]);
    return primaryRes;
  }

  async replaceRaceSignalChunks(raceId: string, chunks: SignalChunk[]): Promise<void> {
    await Promise.all([
      this.#primary.replaceRaceSignalChunks(raceId, chunks),
      this.#secondary.replaceRaceSignalChunks(raceId, chunks),
    ]);
  }

  listRaceSignalChunks(raceId: string, afterSeq?: number): Promise<SignalChunk[]> {
    return this.#primary.listRaceSignalChunks(raceId, afterSeq);
  }

  async saveRaceEvent(
    raceId: string,
    event: RaceSignalEvent,
  ): Promise<{ inserted: boolean }> {
    const [primaryRes] = await Promise.all([
      this.#primary.saveRaceEvent(raceId, event),
      this.#secondary.saveRaceEvent(raceId, event),
    ]);
    return primaryRes;
  }

  listRaceEvents(raceId: string): Promise<RaceSignalEvent[]> {
    return this.#primary.listRaceEvents(raceId);
  }

  getGlobalAthlete(ulid: string): Promise<GlobalAthlete | null> {
    return this.#primary.getGlobalAthlete(ulid);
  }

  async saveGlobalAthlete(athlete: GlobalAthlete): Promise<void> {
    await Promise.all([
      this.#primary.saveGlobalAthlete(athlete),
      this.#secondary.saveGlobalAthlete(athlete),
    ]);
  }

  async saveGlobalAthletes(athletes: GlobalAthlete[]): Promise<void> {
    const saveTo = async (backend: StorageBackend) => {
      if (backend.saveGlobalAthletes) {
        await backend.saveGlobalAthletes(athletes);
      } else {
        for (const a of athletes) {
          await backend.saveGlobalAthlete(a);
        }
      }
    };
    await Promise.all([saveTo(this.#primary), saveTo(this.#secondary)]);
  }

  listGlobalAthletes(opts?: {
    query?: string;
    includeMerged?: boolean;
  }): Promise<GlobalAthlete[]> {
    return this.#primary.listGlobalAthletes(opts);
  }

  findGlobalAthletesByNormalizedName(
    normalizedName: string,
  ): Promise<GlobalAthlete[]> {
    return this.#primary.findGlobalAthletesByNormalizedName(normalizedName);
  }

  getAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<AthleteRaceLink | null> {
    return this.#primary.getAthleteRaceLink(raceId, localAthleteId);
  }

  async saveAthleteRaceLink(link: AthleteRaceLink): Promise<void> {
    await Promise.all([
      this.#primary.saveAthleteRaceLink(link),
      this.#secondary.saveAthleteRaceLink(link),
    ]);
  }

  async saveAthleteRaceLinks(links: AthleteRaceLink[]): Promise<void> {
    await Promise.all([
      this.#primary.saveAthleteRaceLinks(links),
      this.#secondary.saveAthleteRaceLinks(links),
    ]);
  }

  async deleteAthleteRaceLink(
    raceId: string,
    localAthleteId: string,
  ): Promise<boolean> {
    const [primaryRes] = await Promise.all([
      this.#primary.deleteAthleteRaceLink(raceId, localAthleteId),
      this.#secondary.deleteAthleteRaceLink(raceId, localAthleteId),
    ]);
    return primaryRes;
  }

  listAthleteRaceLinksByRace(raceId: string): Promise<AthleteRaceLink[]> {
    return this.#primary.listAthleteRaceLinksByRace(raceId);
  }

  listAthleteRaceLinksByUlid(athleteUlid: string): Promise<AthleteRaceLink[]> {
    return this.#primary.listAthleteRaceLinksByUlid(athleteUlid);
  }

  async listAthleteRaceLinksByUlids(
    athleteUlids: string[],
  ): Promise<AthleteRaceLink[]> {
    if (this.#primary.listAthleteRaceLinksByUlids) {
      return this.#primary.listAthleteRaceLinksByUlids(athleteUlids);
    }
    const lists = await Promise.all(
      [...new Set(athleteUlids)].map((u) =>
        this.#primary.listAthleteRaceLinksByUlid(u)
      ),
    );
    return lists.flat();
  }

  listAthleteRaceLinksByLocalId(
    localAthleteId: string,
  ): Promise<AthleteRaceLink[]> {
    return this.#primary.listAthleteRaceLinksByLocalId(localAthleteId);
  }

  async listAthleteRaceLinksByLocalIds(
    localAthleteIds: string[],
  ): Promise<AthleteRaceLink[]> {
    if (this.#primary.listAthleteRaceLinksByLocalIds) {
      return this.#primary.listAthleteRaceLinksByLocalIds(localAthleteIds);
    }
    const lists = await Promise.all(
      [...new Set(localAthleteIds)].map((id) =>
        this.#primary.listAthleteRaceLinksByLocalId(id)
      ),
    );
    return lists.flat();
  }

  async reassignAthleteRaceLinks(
    fromUlid: string,
    toUlid: string,
  ): Promise<number> {
    const [primaryRes] = await Promise.all([
      this.#primary.reassignAthleteRaceLinks(fromUlid, toUlid),
      this.#secondary.reassignAthleteRaceLinks(fromUlid, toUlid),
    ]);
    return primaryRes;
  }

  getExternalBinding(id: string): Promise<AthleteExternalBinding | null> {
    return this.#primary.getExternalBinding(id);
  }

  async saveExternalBinding(binding: AthleteExternalBinding): Promise<void> {
    await Promise.all([
      this.#primary.saveExternalBinding(binding),
      this.#secondary.saveExternalBinding(binding),
    ]);
  }

  async deleteExternalBinding(id: string): Promise<boolean> {
    const [primaryRes] = await Promise.all([
      this.#primary.deleteExternalBinding(id),
      this.#secondary.deleteExternalBinding(id),
    ]);
    return primaryRes;
  }

  listExternalBindings(opts?: {
    athleteUlid?: string;
    provider?: string;
    externalId?: string;
    status?: ExternalBindingStatus;
  }): Promise<AthleteExternalBinding[]> {
    return this.#primary.listExternalBindings(opts);
  }

  async reassignExternalBindings(
    fromUlid: string,
    toUlid: string,
  ): Promise<number> {
    const [primaryRes] = await Promise.all([
      this.#primary.reassignExternalBindings(fromUlid, toUlid),
      this.#secondary.reassignExternalBindings(fromUlid, toUlid),
    ]);
    return primaryRes;
  }

  async saveNotification(notification: AppNotification): Promise<void> {
    await Promise.all([
      this.#primary.saveNotification(notification),
      this.#secondary.saveNotification(notification),
    ]);
  }

  getNotification(id: string): Promise<AppNotification | null> {
    return this.#primary.getNotification(id);
  }

  listNotifications(opts?: {
    audienceRole?: string;
    limit?: number;
  }): Promise<AppNotification[]> {
    return this.#primary.listNotifications(opts);
  }

  watchRace(
    raceId: string,
    onChange: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#primary.watchRace(raceId, onChange, signal);
  }

  async close(): Promise<void> {
    await Promise.all([
      this.#primary.close(),
      this.#secondary.close(),
    ]);
  }
}
