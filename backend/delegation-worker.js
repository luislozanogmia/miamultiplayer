"use strict";
const http = require("node:http");
function createSocketTransport({ socketPath, credential }) {
  if (
    typeof socketPath !== "string" ||
    !socketPath.startsWith("/") ||
    socketPath.includes("\0") ||
    !/^[a-f0-9]{64}$/.test(credential)
  )
    throw Error("delegation_configuration_invalid");
  return async (route, value) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify(value),
        req = http.request(
          {
            socketPath,
            path: "/v1/worker/" + route,
            method: "POST",
            headers: {
              Authorization: "Bearer " + credential,
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(data),
            },
          },
          (res) => {
            res.on("error", reject);
            const chunks = [];
            let size = 0;
            res.on("data", (c) => {
              size += c.length;
              if (size > 256 * 1024) {
                req.destroy();
                reject(Error("delegation_response_too_large"));
              } else chunks.push(c);
            });
            res.on("end", () => {
              try {
                if (res.statusCode !== 200)
                  throw Error("delegation_request_denied");
                resolve(JSON.parse(Buffer.concat(chunks)));
              } catch (e) {
                reject(e);
              }
            });
          },
        );
      req.setTimeout(15000, () => req.destroy(Error("delegation_timeout")));
      req.on("error", reject);
      req.end(data);
    });
}
function createDelegationWorker({
  transport,
  executor,
  admission,
  intervalMs = 15000,
  warn = console.warn,
  now = Date.now,
}) {
  // Fixed operation names only. Never log response text, account identities or credentials.
  const reported = new Map();
  function report(stage) {
    const time = now();
    if (reported.has(stage) && time - reported.get(stage) < 60000) return;
    reported.set(stage, time);
    warn("App delegation unavailable during " + stage + ".");
  }
  let stopped = false,
    busy = false,
    timer;
  async function tick() {
    if (stopped || busy) return;
    // Never claim jobs while fenced. Protect the complete claim/check/effect
    // transaction against a concurrent host drain.
    let finish;
    try { finish = admission?.enter(); }
    catch (error) {
      if (error.code === "PLATFORM_MAINTENANCE") return;
      throw error;
    }
    busy = true;
    let stage = "catalog";
    try {
      const catalog = await executor.catalog();
      stage = "advertise";
      await transport("advertise", catalog);
      stage = "claim";
      const { job } = await transport("claim", {});
      if (!job) return;
      stage = "execute";
      const result = await executor.execute(job, async () => {
        try {
          return await transport("check", {
            jobId: job.id,
            leaseToken: job.leaseToken,
          });
        } catch (error) {
          report("check");
          throw error;
        }
      });
      stage = "complete";
      await transport("complete", {
        jobId: job.id,
        leaseToken: job.leaseToken,
        ...result,
      });
    } catch {
      report(stage);
    } finally {
      finish?.();
      busy = false;
    }
  }
  return {
    start() {
      if (timer || stopped) return;
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
      timer.unref();
    },
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
module.exports = { createSocketTransport, createDelegationWorker };
