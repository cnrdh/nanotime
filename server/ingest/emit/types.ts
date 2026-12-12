// Emit message codes documentation from:
// https://www.emit.no/wp-content/uploads/2020/06/pc-protocol_1.1.pdf

// 2.2 Emitag passing
// N Tag number
// Y Serial number on unit
// M incident number
// C Postcode
// E Time of incident
// B Message type (M)
// U Date
// T Elapsed time since emitag last saw zero-post/start. Wraps at 4:39:37:215(!) (3 bytes of milliseconds)
// O Number of radio transmissions before complete package
export interface EmitTagMessage {
  "!": number;
  Y: number;
  B: "M";
  D: string;
  E: string;
  T: string;
  C: number;
  M: number;
  N: number;
  O: number;
  z: string;
}

// 2.3 Start/finish
// F: Change in gate status. Format: Fg-s HH:MM:SS.mmm
//      g: 0 = start. 1 = finish.
//      s: 1 = gate is short circuited
//      HH:MM:SS.mmm – time of the incident
// C: Postcode
// M: Incident number
// Y: Serial number
// B: Message type (P)
// U: Date
// W: Time on unit when message is sendt
export interface EmitPortMessage {
  "!": number;
  Y: number;
  B: "P";
  F: string;
  C: number;
  M: number;
  W: string; // (plain) time
  z: string; // (plain) datetime
}
export type EmitMessage = EmitTagMessage | EmitPortMessage;

export interface EmitIncidentApiV1 {
  Incidents: EmitIncident[];
  UnitStatus: EmitUnitStatus;
  NextRequest: string;
  NextSet: string;
}

export interface EmitUnitStatus {
  SerialNumber: number;
  FirstIncidentNumberToday: number;
  NextIncidentNumber: number;
  TimeOnUnit: string;
  PostCode: number;
  OperationMode: number;
  BatteryVoltage: number;
  ChargerVoltage: number;
  IsCharging: boolean;
  BattMilliAmps: number;
  BattPercent: null;
  HardwareFamily: string;
  HardwareType: number;
  SoftwareType: number;
  SoftwareVersion: string;
  IsTurningOff: boolean;
  LoopType: string;
  Loop1Status: string;
  Loop2Status: string;
  RadioStatus: number;
  MobileSignalQuality: number;
  LastMessageReceived: Date;
}

export interface EmitIncident {
  MessageType: string;
  OriginalMessage: string;
  Id: number;
  UnitId: number;
  IncidentTimeStamp?: string | null;
  TransponderNumber?: number;
  PostCode: number;
  IncidentNumber: number;
  ServerTimeStamp: string;
}
