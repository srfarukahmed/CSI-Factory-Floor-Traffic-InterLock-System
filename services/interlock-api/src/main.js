import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  createInterlockService,
  initializeJunctions,
} from "./application/interlock-service.js";
import { createHttpServer } from "./adapters/http/server.js";
import { openStore } from "./adapters/persistence/sqlite-store.js";
import { simulatedController } from "./adapters/controller/simulator.js";

const dataDir = process.env.FACTORY_DATA_DIR ?? "data";
mkdirSync(dataDir, { recursive: true });
const store = openStore(join(dataDir, "factory.sqlite"));
const startedAt = Date.now();
const monotonicStart = performance.now();
const clock = () => startedAt + Math.floor(performance.now() - monotonicStart);
initializeJunctions(store, clock());
const controller = simulatedController(store, clock);
const service = createInterlockService(store, controller, clock);
const publicDir = new URL(
  "../../../apps/operator-console/public/",
  import.meta.url,
);
const server = createHttpServer(service, publicDir);

server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1", () => {
  console.log(
    "Factory Interlock listening at http://127.0.0.1:" + server.address().port,
  );
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    controller.stop();
    server.close(() => store.close());
  });
}
