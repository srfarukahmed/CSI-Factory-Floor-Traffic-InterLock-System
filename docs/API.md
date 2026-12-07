# REST API

Base URL is `http://127.0.0.1:3000/api`. All POSTs take an `application/json` object. Error responses use `{"error":"message"}`.

| Method | Route | Success |
| --- | --- | --- |
| GET | `/junctions` | 200, array of junction snapshots |
| GET | `/junctions/{id}` | 200, junction snapshot |
| POST | `/junctions` | 201, created snapshot |
| POST | `/telemetry/events` | 202 accepted or 200 duplicate/stale |
| POST | `/junctions/{id}/commands` | 202, result and junction snapshot |
| POST | `/controller/ack` | 200, junction snapshot |
| GET | `/junctions/{id}/history` | 200, items and next_before |

Snapshots expose `desired_signals`, `actual_signals`, `mode`, `operating_mode`, `controller_status`, `pending`, `queues` and `queued_vehicles`. Signal keys are `NORTH_SOUTH` and `EAST_WEST`. `pending.id` is the controller command token. Absolute numeric times are Unix milliseconds.

## Create a junction

```json
{"id":"junction-b","name":"Junction B"}
```

IDs must be 1–64 lowercase letters, digits or hyphens and start with a letter or digit. Names must be 1–80 characters after trimming. Duplicate IDs return 409.

## Send telemetry

```json
{
  "junction_id":"junction-a",
  "event_id":"telemetry-100",
  "event_type":"VEHICLE_ARRIVED",
  "vehicle_id":"truck-42",
  "vehicle_type":"TRUCK",
  "direction":"NORTH_SOUTH",
  "sequence_no":1,
  "timestamp":"2026-12-06T12:30:00Z"
}
```

Use `VEHICLE_CLEARED`, a new event ID and a higher sequence for the same vehicle to clear it. Supported vehicle types are `EMERGENCY`, `TRUCK`, `FORKLIFT` and `EMPLOYEE_VEHICLE`. The response is `{"result":"accepted"}`, `{"result":"duplicate"}` or `{"result":"stale"}`. Unknown junctions return 404 and malformed payloads return 400. A duplicate event ID always refers to the first accepted payload for that ID.

## Submit an operator intent

Send one of these bodies to `/junctions/junction-a/commands`.

```json
{"type":"MANUAL_GREEN_REQUEST","direction":"EAST_WEST"}
```

```json
{"type":"RETURN_TO_AUTOMATIC"}
```

Responses include `result` (`accepted` or `already_active`) and `junction`. Conflicting or unavailable manual control returns 409. The API accepts only intents and rejects extra fields.

## Simulate a controller response

```json
{"junction_id":"junction-a","status":"OFFLINE"}
```

```json
{"junction_id":"junction-a","status":"ACK"}
```

```json
{"junction_id":"junction-a","status":"DELAYED_ACK","command_id":"<pending.id>","delay_ms":3500}
```

`ACK`, `NACK`, `OFFLINE` and `DELAYED_ACK` are supported. Copy the pending token from the junction snapshot to bind a response to its command. A missing token selects the current pending command, except that tokenless Offline can simulate losing the controller at any time and tokenless ACK can reconnect an already-faulted controller. A stale token or a response after deadline returns 409. Delay is 0–60000 ms and applies only to `DELAYED_ACK`.

## Read audit history

```text
GET /api/junctions/junction-a/history?type=ACK&direction=EAST_WEST&mode=EMERGENCY&limit=20
```

Filters are optional, exact-match and combined with AND. The mode is the junction mode at the moment the entry is appended. Rows are newest first. Supply `before=<next_before>` to fetch the next page. The limit defaults to 30 and accepts 1–100. Each row includes its sequence ID, junction, timestamp, type, direction, mode and event-specific details.
