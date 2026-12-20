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
function createDelegationWorker({ transport, executor, intervalMs = 15000 }) {
  let stopped = false,
    busy = false,
    timer;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      await transport("advertise", await executor.catalog());
      const { job } = await transport("claim", {});
      if (!job) return;
      const result = await executor.execute(job, () =>
        transport("check", { jobId: job.id, leaseToken: job.leaseToken }),
      );
      await transport("complete", {
        jobId: job.id,
        leaseToken: job.leaseToken,
        ...result,
      });
    } catch {
      /* Retry polling only. The durable executor journal prevents reexecuting uncertain effects. */
    } finally {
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
