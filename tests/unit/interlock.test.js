import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createState,
  timing,
  tick,
  ingest,
  command,
  controllerResponse,
  recover,
} from "../../services/interlock-api/src/domain/interlock.js";

const ns = "NORTH_SOUTH";
const ew = "EAST_WEST";
const noop = () => {};
const manual = (direction) => ({ type: "MANUAL_GREEN_REQUEST", direction });
const arrival = (direction, type = "TRUCK", id = "vehicle") => ({
  event_type: "VEHICLE_ARRIVED",
  vehicle_id: id,
  vehicle_type: type,
  direction,
  sequence_no: 1,
});
function ack(state, now) {
  controllerResponse(
    state,
    { status: "ACK", command_id: state.pending.id },
    now,
    noop,
  );
}
function establishGreen() {
  const state = createState("a", "A", 0);
  command(state, manual(ns), 0, noop);
  tick(state, 2000, noop);
  assert.equal(state.actual_signals[ns], "RED");
  assert.equal(state.desired_signals[ns], "GREEN");
  assert.equal(state.mode, "DEGRADED");
  ack(state, 2100);
  return state;
}

test("emergency overrides a manual lease with acknowledged 5s yellow and 2s all-red", () => {
  const state = establishGreen();
  assert.throws(() => command(state, manual(ew), 2150, noop), /conflicting/);
  ingest(state, arrival(ew, "EMERGENCY"), 2200, noop);
  assert.deepEqual(state.desired_signals, { [ns]: "YELLOW", [ew]: "RED" });
  assert.equal(state.manual.direction, ns);
  assert.throws(() => command(state, manual(ns), 2250, noop), /emergency/);
  ack(state, 2300);
  tick(state, 7299, noop);
  assert.equal(state.pending, null);
  tick(state, 7300, noop);
  assert.equal(state.actual_signals[ns], "YELLOW");
  ack(state, 7400);
  tick(state, 9399, noop);
  assert.equal(state.pending, null);
  tick(state, 9400, noop);
  assert.deepEqual(state.desired_signals, { [ns]: "RED", [ew]: "GREEN" });
  ack(state, 9500);
  assert.deepEqual(state.actual_signals, { [ns]: "RED", [ew]: "GREEN" });
  assert.equal(state.mode, "EMERGENCY");
});

test("superseded green cannot be applied and delayed ACK fails closed", () => {
  const state = createState("a", "A", 0);
  command(state, manual(ns), 2000, noop);
  const old = state.pending.id;
  ingest(state, arrival(ew, "EMERGENCY"), 2020, noop);
  assert.equal(state.pending.direction, ew);
  assert.throws(
    () =>
      controllerResponse(state, { status: "ACK", command_id: old }, 2021, noop),
    /no longer pending/,
  );
  controllerResponse(
    state,
    { status: "DELAYED_ACK", delay_ms: 4000 },
    2030,
    noop,
  );
  tick(state, 2020 + timing.ack, noop);
  assert.equal(state.controller_status, "ACK_TIMEOUT");
  assert.deepEqual(state.actual_signals, { [ns]: "RED", [ew]: "RED" });
  controllerResponse(state, { status: "ACK" }, 6000, noop);
  assert.equal(state.mode, "DEGRADED");
  tick(state, 7999, noop);
  assert.equal(state.pending, null);
  tick(state, 8000, noop);
  assert.equal(state.pending.direction, ew);
});

test("withdrawing the only green request cancels an unapplied controller command", () => {
  const state = createState("a", "A", 0);
  command(state, manual(ns), 2000, noop);
  const old = state.pending.id;
  command(state, { type: "RETURN_TO_AUTOMATIC" }, 2050, noop);
  assert.equal(state.pending, null);
  assert.deepEqual(state.desired_signals, state.actual_signals);
  assert.throws(
    () =>
      controllerResponse(state, { status: "ACK", command_id: old }, 2100, noop),
    /no longer pending/,
  );
});

test("recovery restarts clearance timing and fences off pre-crash commands", () => {
  const state = establishGreen();
  ingest(state, arrival(ew, "EMERGENCY"), 2200, noop);
  ack(state, 2300);
  tick(state, 7300, noop);
  const old = state.pending.id;
  recover(state, 10000, noop);
  assert.equal(state.actual_signals[ns], "YELLOW");
  assert.equal(state.pending, null);
  assert.throws(
    () =>
      controllerResponse(
        state,
        { status: "ACK", command_id: old },
        10010,
        noop,
      ),
    /no longer pending/,
  );
  tick(state, 14999, noop);
  assert.equal(state.pending, null);
  tick(state, 15000, noop);
  ack(state, 15100);
  tick(state, 17099, noop);
  assert.equal(state.pending, null);
  tick(state, 17100, noop);
  assert.equal(state.pending.direction, ew);
});

test("manual expires and NACK or offline hold last-confirmed signals until recovery", () => {
  const state = establishGreen();
  tick(state, timing.manual, noop);
  assert.equal(state.manual, null);
  assert.equal(state.mode, "AUTOMATIC");
  controllerResponse(state, { status: "OFFLINE" }, timing.manual + 1, noop);
  assert.equal(state.actual_signals[ns], "GREEN");
  assert.equal(state.desired_signals[ns], "RED");
  assert.equal(state.mode, "DEGRADED");
  controllerResponse(state, { status: "ACK" }, timing.manual + 2, noop);
  assert.equal(state.pending.color, "YELLOW");
  controllerResponse(
    state,
    { status: "NACK", command_id: state.pending.id },
    timing.manual + 3,
    noop,
  );
  assert.equal(state.controller_status, "NACK");
  assert.equal(state.actual_signals[ns], "GREEN");
  assert.equal(state.pending, null);
});

test("starved opposing demand defeats queue weight after the minimum green", () => {
  const state = createState("a", "A", 0);
  for (let index = 0; index < 10; index++)
    ingest(state, arrival(ns, "TRUCK", "truck-" + index), 0, noop);
  ingest(state, arrival(ew, "EMPLOYEE_VEHICLE"), 1000, noop);
  tick(state, 2000, noop);
  ack(state, 2100);
  tick(state, 45999, noop);
  assert.equal(state.pending, null);
  tick(state, 46000, noop);
  assert.equal(state.pending.color, "YELLOW");
  ack(state, 46100);
  tick(state, 51100, noop);
  ack(state, 51200);
  tick(state, 53200, noop);
  assert.equal(state.pending.direction, ew);
});
