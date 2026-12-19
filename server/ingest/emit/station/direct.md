# Direct Emit station ingestion on Linux

Research and implementation notes, 2026-12-19. This describes a proposed collector; `nt emit serial` is not implemented yet. Connection settings are documented by Emit, but have not been tested against a physical receiver in this session.

## Purpose

Read a finish station directly over USB or serial, preserve its raw messages locally, and forward them to Nanotime with durable retry and idempotent ingestion.

```text
Emit finish station
    -> USB / serial
    -> Linux collector + durable local queue
    -> authenticated Nanotime ingestion
    -> results and live updates
```

This avoids depending on the station's public Emit cloud feed. EQ supports the same general arrangement through EQ Time Recorder. Its documented device-ID format is a recorder prefix followed by the ECB serial number. Both the 2025 and 2026 Førjulsrennet metadata use `CDDBFE-870100048` for finish, consistent with that arrangement. This is evidence of a locally connected Emit receiver, not proof of different-brand finish hardware.

## Connect using USB first

Emit documents USB communication at **115200 baud, 8 data bits, no parity, one stop bit, no flow control**. The FTDI virtual serial driver is included in Linux; a supported device normally appears as `/dev/ttyUSB0` or another `/dev/ttyUSB*` port.

Use the station's USB data port. Prefer its stable `/dev/serial/by-id/` path over a numbered device name that can change after reconnecting.

Connect the powered station and list the available devices:

```bash
ls -l /dev/serial/by-id/
```

Select the actual device, configure the host port, and capture a minute of raw bytes:

```bash
EMIT_PORT='/dev/serial/by-id/<your-Emit-device>'

stty -F "$EMIT_PORT" 115200 raw -echo \
  cs8 -parenb -cstopb -ixon -ixoff -crtscts clocal -hupcl

timeout 60s cat "$EMIT_PORT" > emit-capture.bin
od -Ax -tx1z -N512 emit-capture.bin
```

The capture sends no protocol commands to the station. `timeout` normally exits with status 124 when the minute expires; the captured file remains available. The Linux user needs access to the selected serial device. On systems using the `dialout` group, membership may be required.

Use one reader per port. Two processes reading the same serial stream do not each receive a complete copy. If another timing application must consume the same data, use a supported separate output or a single collector that distributes complete frames to both consumers.

### Other physical interfaces

Do not assume USB settings apply to every serial connection. The older ECB/ETS protocol lists RS-232 at 9600 baud and RS-485 at 19200; the ETS2 manual lists newer serial-interface settings. EQ's Moxa instructions use 19200. Confirm the model, firmware, interface and configured settings before connecting through RS-232 or RS-485. A USB-to-RS-232 adapter still connects to the station's RS-232 interface, not its USB interface.

## Read the wire protocol

The documented protocol uses **STX (`0x02`) and ETX (`0x03`)** to delimit frames, with tab-separated fields. Fields can appear in different orders. Unknown fields must not prevent archiving a frame.

The collector must handle fragmented frames and multiple frames within one read; a newline-based reader is insufficient. Preserve the original bytes before decoding text, especially because corrupted status text has been observed in both Emit HTML and API responses.

Relevant message content includes:

- Chip passages: tag identity, receiver serial, incident sequence, station code, station time and chip elapsed counter.
- Gate/photocell transitions: channel, electrical state, incident sequence and station time.
- Status: device identity, clock, retained incident range and hardware health.

Capture both chip and gate messages. Nanotime needs both to retain its existing start-gate and finish-photocell processing.

The device sends live events automatically. The protocol also provides replay requests starting at a specified incident number and requests for individual incidents. These can support recovery after a connection gap. Command transmission and supported protocol modes must be checked against the actual receiver; the older protocol specifies pacing between command bytes.

## Nanotime integration requirements

The current code has useful parsing and timing components:

- `../parse.ts` parses tab-separated Emit fields.
- `../to_time_signal.ts` converts the existing API-shaped messages into timing signals.
- `../../../timing/engine.ts` processes signals and recomputes results.
- `../../../api/signal_chunks_handler.ts` has authenticated normalized signal ingestion, but is not a raw serial upload endpoint.

A direct collector cannot simply submit serial frames to the existing Emit API decoder. That decoder currently expects API-added `!` identifiers and `z` timestamps, and its clock parser accepts only up to three fractional digits. Direct ETS2 gate records can have finer precision.

The adapter and upload path need:

1. **Raw storage before parsing.** Retain the original bytes and receipt metadata, including undecodable frames. Do not silently replace corrupted bytes in the archive.
2. **Precise timestamps.** Preserve station time at its supplied precision using BigInt nanoseconds. Keep receipt time separate. Use a validated device date or explicit race-date context; replayed historical messages must not be assigned today's date merely because they arrived today.
3. **String tag IDs.** Keep tag identifiers as strings throughout ingestion.
4. **Durable delivery.** Persist pending uploads locally, retry after network failures, and mark delivery complete only after the server acknowledges durable storage. Resume the queue after process or machine restart.
5. **Stable event identity.** Deduplicate across reconnects and retries, account for device sequence resets, and recognize the same event arriving over USB and the public API. Do not use the process start time or a fresh random ID as an event's identity.
6. **Gap recovery.** Track successfully persisted incident sequences and recover missing messages where the device supports replay. A high sequence number alone does not prove all earlier messages arrived.
7. **Authenticated server ingestion.** Authorize the collector for its race, retain source provenance, and use the normal recomputation and publication path. An HTTP success response must correspond to durable acceptance.
8. **Observable health.** Report the connected receiver, last received frame, last acknowledged upload, pending queue length, sequence gaps and invalid frames.

The proposed CLI entry point is `nt emit serial`. Its port, race, baud rate, date/time-zone context, spool location and destination should be explicit. Initial operation should capture and validate the current device output before enabling replay requests or uploads.

## First validation

Obtain a raw capture containing a status message, one chip passage and one photocell transition. Record the receiver model, firmware, selected protocol and interface settings with it.

Use that capture as a fixture, together with pseudo-terminal tests covering fragmented frames, multiple frames per read, corrupted bytes, disconnect/reconnect, queue restart, repeated uploads, sequence resets and duplicate USB/API observations. Verify that event timestamps and final results remain identical through replay. Hardware validation remains necessary after simulated tests pass.

## Sources

- [Emit ECB/ETS PC protocol 1.1](https://www.emit.no/wp-content/uploads/2020/06/pc-protocol_1.1.pdf): framing, fields, connection settings and replay commands. This is an older protocol document; validate receiver-specific differences.
- [Emit ETS2 manual, revision 2.1](https://emit.no/wp-content/uploads/2021/03/ETS2-eng.pdf): USB/serial interfaces and finer gate timing precision.
- [Emit ECB1 support](https://emit.no/en/support-base/emit-malstasjon-ecb1/): manuals, wiring and protocol downloads.
- [FTDI Linux installation guide](https://ftdichip.com/wp-content/uploads/2020/08/AN_220_FTDI_Drivers_Installation_Guide_for_Linux-1.pdf): built-in virtual serial support and `/dev/ttyUSB*` devices.
- [EQ Time Recorder with Emit ECB/ETS and Moxa](https://eqtiming.freshdesk.com/nb-NO/support/solutions/articles/19000094377-oppsett-av-timerecorder-emit-ets1-ecb1-moxa-i-eq-admin): direct receiver connections and recorder-prefixed device IDs.
