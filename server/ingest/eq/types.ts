export interface EqEvent {
  Klasser: { [key: string]: Klasser };
  Puljer: { [key: string]: Puljer };
  Stasjoner: { [key: string]: Stasjoner };
  StasjonsOppsett: { [key: string]: StasjonsOppsett };
  Etapper: { [key: string]: Etapper };
  Gjennomforing: unknown[];
  Deltaker: null;
  LagKonkurranse: unknown[];
  Serier: Serier;
  RangeringsKlasser: RangeringsKlasser;
  Runder: Runder;
  ResultatOppsett: ResultatOppsett;
  Gren: Gren;
  Forbund: Forbund;
  Disiplin: Disiplin;
  RangeringOpplosning: number;
  ResultatOpplosning: number;
  ErRundeRitt: boolean;
  Dato: Date;
  Diplom: boolean;
  Sted: string;
  Arrangor: string;
  Bilder: boolean;
  StatistikkId: number;
  LenkeUID: number;
  GjemStartInfo: boolean;
  QRTiming: boolean;
  StartTid: Date;
  StoppTid: Date;
  LiveURL: string;
  EksternUrl: null;
  TimezoneOffset: string;
  Avrund: number;
  Land: Land;
  HeatPlan: unknown[];
  Url: string;
  Pamelding: Pamelding;
  ArrangementStartDato: Date;
  ArrangementStoppDato: Date;
  Resultat: boolean;
  ContestantListURL: string;
  GeoFence: null;
  UID: number;
  Navn: string;
  Aktiv: Date;
  TidsSone: string;
  ForsteStart: Date;
  Sortering: number;
  Publiseres: boolean;
  Kjede: null;
  KlubbFormat: null;
}

export interface Disiplin {
  UID: number;
  Navn: string;
  Kode: string;
}

export interface Etapper {
  Resultatopplosning: number;
  Omgang: number;
  Nummer: number;
  Nivaa: number;
  Resultat_lenke: number;
  OverrideDefaultTrackSpeed: null;
  Klasser: { [key: string]: Klasser };
  EtappeRegler: unknown[];
  GjemFraLive: boolean;
  StartnummerVisSiffer: number;
  Kart: Kart;
  Seksjon: boolean;
  Runder: number;
  SeksjonNetto: boolean;
  Jaktstart: boolean;
  Km: number;
  Type: Type;
  VirtuellType: number;
  VirtuellTypeUrl: string;
  ForsteStart: Date;
  ResultatOppsett: ResultatOppsett | null;
  SelfTiming: number;
  EtappeUIDVirtual: null;
  SelfTiming_Manual: number;
  SelfTiming_Upload: number;
  SelfTiming_EQME: number;
  SelfTimingMode: number;
  HeatSortUID: null;
  StasjonStoppNavn: Navn | null;
  Grade: null;
  RaceQuality: null;
  UID: number;
  Navn: string;
  StasjonsOppsettUID: number;
}

export interface Kart {
  UID: number;
  Navn: string;
}

export interface Klasser {
  EtappeUID: number;
  FellesStart: boolean;
  GjemLive: boolean;
  Offisiell: boolean;
  PremieAndel: number;
  PremieAndelType: number;
  Prioritet: number;
  StartTid: Date | null;
  MerkeKrav: number;
  MerkeType: string;
  Navn: string;
  Rangering: boolean;
  Runder: number;
  UID: number;
  VisTider: boolean;
  AlderFom: number;
  AlderTom: number;
  Kjonn: Kjonn;
}

export enum Kjonn {
  F = "f",
  M = "m",
}

export interface ResultatOppsett {
  KlasseVisning: boolean;
  KlubbFormat: string;
  VisChipnumbers: boolean;
  VisTotallister: boolean;
  VisDistanse: boolean;
  BakgrunnsfargeSekunder: number;
  NavnFormat: string;
  VisDeltatt: boolean;
  VisPulje: boolean;
  VisPoeng: boolean;
  VisTrend: boolean;
  AntallRader: number;
  Theme: Theme | null;
  Trackers: unknown[] | null;
  VisTid: boolean;
  VisDiff: boolean;
  FullfortTid: boolean;
  SplitView: boolean;
  VisKlubb: boolean;
  VisLivetrack: boolean;
  FotoLink: string;
  VideoLink: string;
  DiffdataType: number;
  VisFodt: boolean;
  VisPanelresultat: boolean;
  VisCupProlog: boolean;
  VisCupStarttid: boolean;
  EQTrackPushAmount: number;
  VisNasjon: boolean;
  TillatGenerering: boolean;
  TrackonlyGPS: boolean;
  DisableLiveTrackingEstimate: boolean;
  EQMENotInUseGlobal: boolean;
  VisDeltakerListe: boolean;
  HideSplitResults: boolean;
  EQTrackPushSecond: number;
  NoGpsDropoffSeconds: number;
  RankExitStatus: null;
  HeaderColor: null;
  Color1: null;
  Color2: null;
  SortIdDesc: boolean;
  VisLiveShooting: boolean;
  HideTrackingOnLive: boolean;
}

export interface Theme {
  Partners: unknown[];
  Banner: null;
  ChTime: null;
  BannerFormat: null;
  ChipSeachLogo: null;
  Css: null;
  CssOverride: null;
  Icon: null;
  LayoutPath: null;
  Navn: string;
  Pages: null;
  PagesHtml: null;
  ScriptFile: null;
  UID: number;
  EQMeBackground: null;
  Pictogram: null;
  EQMeColor: null;
  Color1: null;
  Color2: null;
}

export enum Navn {
  Forvarsel = "Forvarsel",
  Mål = "Mål",
  Passering = "Passering",
}

export enum Type {
  Mass = "mass",
}

export interface Forbund {
  UID: number;
  Navn: string;
  Land: Land | null;
}

export interface Land {
  UID: number;
  Navn: string;
  ISO2: string;
  ISO3: string;
  Fifa: string;
  IOC: string;
  Longitude: number | null;
  Latitude: number | null;
}

export interface Gren {
  UID: number;
  Navn: string;
  Kode: null | string;
  Hastighet: number;
  Parent: Parent;
}

export interface Parent {
  Id: number;
  Name: string;
  Parent: Parent | null;
  SportIds: number[];
  SortOrder: number;
}

export interface Pamelding {
  ProfilNavn: string;
  Aktiv: boolean;
  EksternLink: string;
  Fra: Date;
  Til: Date;
  OrdinarTil: null;
  Avmelding: null;
  Cancelled: boolean;
  LinkedAddress: null;
}

export interface Puljer {
  WaveStartTidFormatert: null;
  BruttoTid: boolean;
  EtappeUID: number;
  Leading: boolean;
  Navn: string;
  Runder: number;
  StartTid: Date;
  UID: number;
  WaveStartTid: null;
}

// export interface RangeringsKlasser {
// }

export interface Runder {
  [x: string]: The33039;
}

export interface The33039 {
  Resultatopplosning: number;
  Omgang: number;
  Nummer: number;
  Nivaa: number;
  Resultat_lenke: number;
  OverrideDefaultTrackSpeed: null;
  Klasser: { [key: string]: Klasser };
  EtappeRegler: unknown[];
  GjemFraLive: boolean;
  StartnummerVisSiffer: number;
  Kart: Kart;
  Seksjon: boolean;
  Runder: number;
  SeksjonNetto: boolean;
  Jaktstart: boolean;
  Km: number;
  Type: Type;
  VirtuellType: number;
  VirtuellTypeUrl: string;
  ForsteStart: Date;
  ResultatOppsett: null;
  SelfTiming: number;
  EtappeUIDVirtual: null;
  SelfTiming_Manual: number;
  SelfTiming_Upload: number;
  SelfTiming_EQME: number;
  SelfTimingMode: number;
  HeatSortUID: null;
  StasjonStoppNavn: Navn;
  Grade: null;
  RaceQuality: null;
  UID: number;
  Navn: string;
  StasjonsOppsettUID: number;
}

export interface Serier {
  "1785": The1785;
}

export interface The1785 {
  UID: number;
  Navn: string;
  Forbund: Forbund;
  Gren: Gren;
  Sesong: number;
  Nivaa: Nivaa;
  ArrangorUID: number;
  Klasser: { [key: string]: Klasser };
  Arrangementer: RangeringsKlasser;
}

export interface Nivaa {
  Id: number;
  Name: string;
  Sort: number;
  Code: null;
  ShowForOrganizer: boolean;
}

export interface Stasjoner {
  StasjonsOppsett: { [key: string]: StasjonsOppsett };
  Kontrollere: unknown[];
  Nummer: number;
  ErSkyting: boolean;
  Alias: string;
  Aliases: Alias[];
  UID: number;
  Navn: Navn;
  Latitude: number;
  Longitude: number;
}

export interface Alias {
  From: Date;
  To: Date;
  Value: string;
}

export interface StasjonsOppsett {
  Stasjon: Stasjon;
  Er_offentlig: boolean;
  Etappenummer: number;
  Legnummer: number;
  Speaker_ut: boolean;
  Km: number;
  EtappeUID: number;
  Er_stopp: boolean;
  Er_start: boolean;
  Speaker_inn: boolean;
  Rundenummer: number;
  NettoStart: boolean;
  Print: boolean;
  Starttid: Date;
  Stopptid: Date;
  Obligatorisk: boolean;
  GPSAvlesning: number;
  RundeMaximumTid: null;
  RundeMinimumTid: number;
  Pretiming: boolean;
  NeutralIn: boolean;
  NeutralOut: boolean;
  IgnoreInSplit: boolean;
  UID: number;
  Navn: Navn;
  SekunderGlatting: number;
  Sortering: number;
}

export interface Stasjon {
  StasjonsOppsett: RangeringsKlasser;
  Kontrollere: unknown[];
  Nummer: number;
  ErSkyting: boolean;
  Alias: string;
  Aliases: Alias[];
  UID: number;
  Navn: Navn;
  Latitude: number;
  Longitude: number;
}

// CONTESTANTS

export interface Contestant {
  Utover: Utover;
  Startnummer: number;
  Pulje: { Navn: string };
  Klasse: Klasse;
  KlubbTeamFormatert: string;
  Chip1: string;
  Chip2: string;
  Status: { Navn: string; Visible: boolean };
  EtappeDeltaker: object;
  Region: { Navn: string };
  Registrert: Date | string; //"2026-01-19T11:08:45.332814",

  // Contestant members:
  //
  // [
  //   "UID",              "Startnummer",
  //   "FullStartnummer",  "Skive",
  //   "Utover",           "Klubbnavn",
  //   "Klasse",           "Arrangement",
  //   "Data",             "KlubbTeamFormatert",
  //   "Chips",            "Chip1",
  //   "Chip2",            "Status",
  //   "BekreftetTid",     "GPSDevice",
  //   "EQMENotInUse",     "IgnoreForTracking",
  //   "Lag",              "Alder",
  //   "Klubb",            "EQLisens",
  //   "EventLicenseUID",  "Team",
  //   "Registrert",       "Region",
  //   "AKDeltatt",        "Pulje",
  //   "SisteGPSPosisjon", "Anonym",
  //   "Premie",           "Rally",
  //   "LagNavn",          "TeamName",
  //   "Lisens",           "StafettDeltakere",
  //   "EtappeDeltaker"
  // ]
}

export interface Utover {
  UID: number;
  Fornavn: string;
  Etternavn: string;
  Kjonn: string;
  Klubb: Klubb;
  Team: Klubb;
  Land: Land;
  Klubbnavn: string;
  NavnFormatert: string;
  Alder: number;
  Aar: number;
  Enhet: null;
  NotDuplicates: null;
}

// Lisens: {
//   "14": { Type: "FISCODE", Kode: "", Roles: {} },
//   "40": { Type: "NIF BUYPASSID", Kode: "", Roles: {} },
//   "45": { Type: "NIF PERSONID", Kode: "", Roles: {} }
// },

export interface Klubb {
  UID: number;
  Navn: string;
  SAID: number | null;
}

export interface Klasse {
  Navn: string;
  AlderFom: number;
  AlderTom: number;
  Kjonn: "m" | "f";
}

export interface EtappeDeltakerRecord {
  DNS: boolean;
  DNF: boolean;
  DNC: boolean;
  DSQ: boolean;
  LAP: boolean;
  DNQ: boolean;
  Fullfort: boolean;
  Etappe: Etappe;
  Starttid: Date | string; //"2026-01-31T11:06:15";

  StarttidFormatert: string;
}

export interface Etappe {
  UID: number;
  Navn: string;
  StasjonsOppsettUID: number;
  Nivaa: number;
}
