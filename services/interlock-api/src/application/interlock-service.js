import {
  createState,
  directions,
  priorities,
  vehicleQueue,
  Rejection,
  command,
  ingest,
  recover,
} from "../domain/interlock.js";

function projection(state) {
  const { vehicles, ...publicState } = state;
  return {
    ...publicState,
    queued_vehicles: Object.entries(vehicles)
      .filter(([, vehicle]) => vehicle.queued)
      .map(([vehicle_id, vehicle]) => ({
        vehicle_id,
        vehicle_type: vehicle.type,
        direction: vehicle.direction,
        sequence_no: vehicle.sequence,
      })),
    queues: Object.fromEntries(
      directions.map((direction) => {
        const queue = vehicleQueue(state, direction);
        return [
          direction,
          {
            count: queue.length,
            oldest_arrived_at: queue.length
              ? Math.min(...queue.map((v) => v.arrived_at))
              : null,
            by_type: Object.fromEntries(
              Object.keys(priorities).map((type) => [
                type,
                queue.filter((v) => v.type === type).length,
              ]),
            ),
          },
        ];
      }),
    ),
  };
}
function found(value) {
  if (!value) throw new Rejection("Junction does not exist.", 404);
  return value;
}

export function initializeJunctions(store, now) {
  const junctions = store.list();
  if (!junctions.length) {
    store.create(createState("junction-a", "Junction A", now), now);
    return;
  }
  for (const { id } of junctions) {
    store.mutate(id, now, (state, audit) => recover(state, now, audit));
  }
}

export function createInterlockService(store, controller, clock = Date.now) {
  return {
    listJunctions: () => store.list().map(projection),
    getJunction: (id) => projection(found(store.get(id))),
    createJunction(input) {
      const now = clock();
      const state = createState(input.id, input.name.trim(), now);
      if (!store.create(state, now))
        throw new Rejection("That junction ID already exists.");
      return projection(state);
    },
    recordTelemetry(event) {
      const now = clock();
      return found(
        store.mutate(event.junction_id, now, (state, audit, claim) => {
          if (!claim(event.event_id)) return "duplicate";
          return ingest(state, event, now, audit);
        }),
      ).result;
    },
    submitCommand(id, intent) {
      const now = clock();
      const { result, state } = found(
        store.mutate(id, now, (state, audit) => {
          try {
            return command(state, intent, now, audit);
          } catch (error) {
            if (!(error instanceof Rejection)) throw error;
            audit("COMMAND_REJECTED", intent.direction, {
              type: intent.type,
              reason: error.message,
            });
            return error;
          }
        }),
      );
      if (result instanceof Rejection) throw result;
      return { result, junction: projection(state) };
    },
    respondToController(input) {
      return projection(
        found(controller.respond(input.junction_id, input, clock())).state,
      );
    },
    listHistory(id, filters) {
      found(store.get(id));
      const items = store.history(id, filters);
      return {
        items,
        next_before: items.length === filters.limit ? items.at(-1).id : null,
      };
    },
  };
}
