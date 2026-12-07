import { controllerResponse, tick } from "../../domain/interlock.js";

const defaultAckDelay = 900;

export function simulatedController(store, clock, onError = console.error) {
  const timer = setInterval(() => {
    try {
      const now = clock();
      for (const { id } of store.list()) {
        store.mutate(id, now, (state, audit) => {
          tick(state, now, audit);
          const pending = state.pending;
          if (
            pending &&
            now >= (pending.auto_at ?? pending.issued_at + defaultAckDelay)
          ) {
            controllerResponse(
              state,
              { status: "ACK", command_id: pending.id },
              now,
              audit,
            );
          }
        });
      }
    } catch (error) {
      onError(error);
    }
  }, 100);
  return {
    respond: (id, response, now) =>
      store.mutate(id, now, (state, audit) =>
        controllerResponse(state, response, now, audit),
      ),
    stop: () => clearInterval(timer),
  };
}
