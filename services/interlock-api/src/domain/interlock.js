import { randomUUID } from "node:crypto";

export const directions = ["NORTH_SOUTH", "EAST_WEST"];
export const priorities = {
  EMERGENCY: 30,
  TRUCK: 12,
  FORKLIFT: 6,
  EMPLOYEE_VEHICLE: 2,
};
export const timing = {
  yellow: 5000,
  red: 2000,
  green: 8000,
  manual: 30000,
  ack: 3000,
};
export const allRed = () => ({ NORTH_SOUTH: "RED", EAST_WEST: "RED" });

export class Rejection extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

export function createState(id, name, now) {
  return {
    id,
    name,
    vehicles: {},
    manual: null,
    desired_signals: allRed(),
    actual_signals: allRed(),
    pending: null,
    last_green: null,
    actual_since: now,
    controller_status: "ONLINE",
    recovering: false,
    operating_mode: "AUTOMATIC",
    mode: "AUTOMATIC",
  };
}

export function vehicleQueue(state, direction) {
  return Object.values(state.vehicles).filter(
    (vehicle) => vehicle.queued && vehicle.direction === direction,
  );
}

function select(state, now, audit) {
  if (state.manual && state.manual.expires_at <= now) {
    audit("MANUAL_EXPIRED", state.manual.direction);
    state.manual = null;
  }
  const queues = directions.map((direction) => {
    const vehicles = vehicleQueue(state, direction);
    const oldest = Math.max(
      0,
      ...vehicles.map((v) => (now - v.arrived_at) / 1000),
    );
    const priority = Math.max(0, ...vehicles.map((v) => priorities[v.type]));
    const emergencyWait = Math.max(
      -1,
      ...vehicles
        .filter((v) => v.type === "EMERGENCY")
        .map((v) => (now - v.arrived_at) / 1000),
    );
    return {
      direction,
      emergencyWait,
      oldest,
      score: vehicles.length * 4 + priority + oldest * 0.5,
    };
  });
  const emergency = queues
    .filter((queue) => queue.emergencyWait >= 0)
    .sort((a, b) => b.emergencyWait - a.emergencyWait)[0];
  state.operating_mode = emergency
    ? "EMERGENCY"
    : state.manual
      ? "MANUAL"
      : "AUTOMATIC";
  if (emergency) return emergency.direction;
  if (state.manual) return state.manual.direction;
  const starved = queues
    .filter(
      (queue) => queue.direction !== state.last_green && queue.oldest >= 45,
    )
    .sort((a, b) => b.oldest - a.oldest)[0];
  if (starved) return starved.direction;
  return queues
    .sort((a, b) => b.score - a.score)
    .find((queue) => queue.score > 0)?.direction;
}

function updateMode(state) {
  state.mode =
    state.pending || state.recovering || state.controller_status !== "ONLINE"
      ? "DEGRADED"
      : state.operating_mode;
}

function issue(state, direction, color, now, audit) {
  const signals = allRed();
  if (direction) signals[direction] = color;
  state.desired_signals = signals;
  state.pending = {
    id: randomUUID(),
    direction,
    color,
    issued_at: now,
    deadline: now + timing.ack,
    auto_at: null,
  };
  updateMode(state);
  audit("CONTROLLER_COMMAND", direction, { id: state.pending.id, color });
}

function fault(state, status, audit) {
  const pending = state.pending;
  state.pending = null;
  state.controller_status = status;
  state.recovering = true;
  state.desired_signals = allRed();
  updateMode(state);
  audit(status, pending?.direction, { command_id: pending?.id });
}

function confirm(state, now, audit) {
  const pending = state.pending;
  state.actual_signals = { ...state.desired_signals };
  if (pending.color === "GREEN") state.last_green = pending.direction;
  state.actual_since = now;
  state.pending = null;
  updateMode(state);
  audit("ACK", pending.direction, {
    command_id: pending.id,
    color: pending.color,
  });
}

export function tick(state, now, audit) {
  const target = select(state, now, audit);
  updateMode(state);
  if (state.pending && now >= state.pending.deadline)
    fault(state, "ACK_TIMEOUT", audit);
  if (state.controller_status !== "ONLINE") return;
  if (state.pending?.color === "GREEN" && state.pending.direction !== target) {
    audit("COMMAND_SUPERSEDED", state.pending.direction, {
      command_id: state.pending.id,
    });
    state.pending = null;
    state.desired_signals = { ...state.actual_signals };
    updateMode(state);
  }
  if (state.pending) return;

  const green = directions.find(
    (direction) => state.actual_signals[direction] === "GREEN",
  );
  const yellow = directions.find(
    (direction) => state.actual_signals[direction] === "YELLOW",
  );
  const elapsed = now - state.actual_since;
  if (green) {
    const urgent = state.operating_mode !== "AUTOMATIC";
    if (
      state.recovering ||
      (target && target !== green && (urgent || elapsed >= timing.green))
    ) {
      issue(state, green, "YELLOW", now, audit);
    }
  } else if (yellow) {
    if (elapsed >= timing.yellow) issue(state, null, "RED", now, audit);
  } else if (elapsed >= timing.red) {
    if (state.recovering) {
      state.recovering = false;
      updateMode(state);
      audit("RECOVERY_COMPLETE");
    }
    if (target) issue(state, target, "GREEN", now, audit);
  }
}

export function ingest(state, event, now, audit) {
  const previous = Object.hasOwn(state.vehicles, event.vehicle_id)
    ? state.vehicles[event.vehicle_id]
    : null;
  if (previous && event.sequence_no <= previous.sequence) {
    audit("STALE_TELEMETRY", event.direction, event);
    return "stale";
  }
  state.vehicles[event.vehicle_id] = {
    sequence: event.sequence_no,
    type: event.vehicle_type,
    direction: event.direction,
    queued: event.event_type === "VEHICLE_ARRIVED",
    arrived_at:
      previous?.queued && previous.direction === event.direction
        ? previous.arrived_at
        : now,
  };
  audit(event.event_type, event.direction, event);
  tick(state, now, audit);
  return "accepted";
}

export function command(state, intent, now, audit) {
  if (intent.type === "MANUAL_GREEN_REQUEST") {
    if (state.controller_status !== "ONLINE" || state.recovering)
      throw new Rejection("Controller recovery is in progress.");
    if (
      directions.some((direction) =>
        vehicleQueue(state, direction).some(
          (vehicle) => vehicle.type === "EMERGENCY",
        ),
      )
    ) {
      throw new Rejection("An emergency currently has priority.");
    }
    if (
      state.manual?.expires_at > now &&
      state.manual.direction !== intent.direction
    ) {
      throw new Rejection("A conflicting manual request is active.");
    }
    if (state.manual?.expires_at > now) return "already_active";
    state.manual = {
      direction: intent.direction,
      expires_at: now + timing.manual,
    };
  } else {
    state.manual = null;
  }
  audit(intent.type, intent.direction);
  tick(state, now, audit);
  return "accepted";
}

export function controllerResponse(state, response, now, audit) {
  const pending = state.pending;
  if (
    response.status === "ACK" &&
    !pending &&
    !response.command_id &&
    state.controller_status !== "ONLINE"
  ) {
    state.controller_status = "ONLINE";
    state.actual_since = now;
    audit("CONTROLLER_RESTORED");
  } else if (response.status === "OFFLINE") {
    if (response.command_id && response.command_id !== pending?.id)
      throw new Rejection("Command is no longer pending.");
    fault(state, "OFFLINE", audit);
  } else {
    if (!pending || (response.command_id && response.command_id !== pending.id))
      throw new Rejection("Command is no longer pending.");
    if (now >= pending.deadline)
      throw new Rejection("Command acknowledgement deadline has passed.");
    if (response.status === "NACK") fault(state, "NACK", audit);
    else if (response.status === "DELAYED_ACK") {
      pending.auto_at = now + response.delay_ms;
      audit("ACK_SCHEDULED", pending.direction, {
        command_id: pending.id,
        delay_ms: response.delay_ms,
      });
    } else confirm(state, now, audit);
  }
  tick(state, now, audit);
}

export function recover(state, now, audit) {
  state.pending = null;
  state.recovering = true;
  state.desired_signals = allRed();
  state.actual_since = now;
  updateMode(state);
  audit("PROCESS_RESTART");
}
