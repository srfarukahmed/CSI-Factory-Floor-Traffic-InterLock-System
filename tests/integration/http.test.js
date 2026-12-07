import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const ns = "NORTH_SOUTH";
const ew = "EAST_WEST";
const manual = (direction) => ({ type: "MANUAL_GREEN_REQUEST", direction });
const arrival = (direction) => ({
  event_type: "VEHICLE_ARRIVED",
  vehicle_id: "vehicle",
  vehicle_type: "TRUCK",
  direction,
  sequence_no: 1,
});

test(
  "HTTP handles concurrent replay, stale ordering, input rejection, isolation and persisted restart",
  { timeout: 10000 },
  async () => {
    const data = await mkdtemp(join(tmpdir(), "factory-test-"));
    let service;
    async function start() {
      service = spawn(
        process.execPath,
        ["services/interlock-api/src/main.js"],
        {
          env: { ...process.env, PORT: "0", FACTORY_DATA_DIR: data },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      return new Promise((resolve, reject) => {
        service.once("error", reject);
        service.once("exit", (code) =>
          reject(new Error("Server exited before listening: " + code)),
        );
        service.stdout.on("data", (chunk) => {
          const url = chunk.toString().match(/http:\/\/(?:127\.0\.0\.1|0\.0\.0\.0):\d+/)?.[0]?.replace("0.0.0.0", "127.0.0.1");
          if (url) resolve(url);
        });
      });
    }
    async function stop() {
      if (!service || service.exitCode !== null || service.signalCode !== null)
        return;
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    try {
      let base = await start();
      async function call(path, payload) {
        const response = await fetch(
          base + path,
          payload === undefined
            ? {}
            : {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
              },
        );
        return { status: response.status, body: await response.json() };
      }
      for (const asset of ["/", "/app.js", "/styles.css"])
        assert.equal((await fetch(base + asset)).status, 200);
      assert.equal(
        (await call("/api/junctions", { id: "junction-b", name: "Junction B" }))
          .status,
        201,
      );
      const truck = {
        ...arrival(ns),
        junction_id: "junction-b",
        event_id: "truck-1",
        timestamp: new Date().toISOString(),
      };
      assert.equal(
        (
          await call("/api/telemetry/events", {
            ...truck,
            timestamp: "2026-02-30T12:00:00Z",
          })
        ).status,
        400,
      );
      const requests = await Promise.all(
        Array.from({ length: 6 }, () => call("/api/telemetry/events", truck)),
      );
      assert.equal(
        requests.filter((result) => result.body.result === "accepted").length,
        1,
      );
      assert.equal(
        requests.filter((result) => result.body.result === "duplicate").length,
        5,
      );
      assert.equal(
        (
          await call("/api/telemetry/events", {
            ...truck,
            event_id: "truck-stale",
          })
        ).body.result,
        "stale",
      );
      const clearFirst = {
        ...truck,
        vehicle_id: "late",
        event_id: "clear-first",
        sequence_no: 2,
        event_type: "VEHICLE_CLEARED",
      };
      assert.equal(
        (await call("/api/telemetry/events", clearFirst)).status,
        202,
      );
      assert.equal(
        (
          await call("/api/telemetry/events", {
            ...truck,
            vehicle_id: "late",
            event_id: "late-arrival",
          })
        ).body.result,
        "stale",
      );
      assert.equal(
        (
          await call("/api/junctions/junction-b/commands", {
            ...manual(ew),
            actual_signals: {},
          })
        ).status,
        400,
      );
      assert.equal(
        (await call("/api/junctions/junction-b/commands", manual(ew))).status,
        202,
      );
      assert.equal(
        (await call("/api/junctions/junction-a")).body.queues[ns].count,
        0,
      );
      await stop();
      const db = new DatabaseSync(join(data, "factory.sqlite"));
      try {
        assert.throws(
          () => db.exec("UPDATE history SET type = 'edited'"),
          /Audit history is immutable/,
        );
        assert.throws(
          () => db.exec("DELETE FROM history"),
          /Audit history is immutable/,
        );
      } finally {
        db.close();
      }
      base = await start();
      const recovered = (await call("/api/junctions/junction-b")).body;
      assert.equal(recovered.manual.direction, ew);
      assert.equal(recovered.queues[ns].count, 1);
      assert.equal(recovered.mode, "DEGRADED");
      assert.equal(
        (await call("/api/telemetry/events", truck)).body.result,
        "duplicate",
      );
      const history = (
        await call(
          "/api/junctions/junction-b/history?type=VEHICLE_ARRIVED&direction=NORTH_SOUTH",
        )
      ).body;
      assert.equal(history.items.length, 1);
      assert.equal(
        (await call("/api/junctions/junction-b/history?type=PROCESS_RESTART"))
          .body.items.length,
        1,
      );
    } finally {
      await stop();
      await rm(data, { recursive: true, force: true });
    }
  },
);

