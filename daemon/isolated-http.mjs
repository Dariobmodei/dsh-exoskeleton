// A system may hand listen(0) an HTTP port rejected by the Fetch client.
// For disposable loopback fixtures only, let listen itself claim a high port.
// There is no probe-then-bind window and no change to explicit daemon ports.
import { randomInt } from "node:crypto";
import { once } from "node:events";

export async function listenIsolatedHttp(server,host="127.0.0.1") {
  if (host !== "127.0.0.1" && host !== "::1") throw Error("Isolated HTTP requires loopback");
  for (let attempt=0;;attempt++) {
    try {
      server.listen(randomInt(49152,65536),host);
      await once(server,"listening");
      return;
    } catch (err) {
      if (err?.code !== "EADDRINUSE" || attempt >= 7) throw err;
    }
  }
}
