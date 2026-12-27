import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// Windows dynamic ranges may start at 1024. These non-privileged ports
// are reserved by Fetch, including the consecutive H.323 and IRC ports.
const restricted = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenHttp(server: Server, host = "127.0.0.1", requested = 0): Promise<number> {
  for (let attempt = 0; attempt <= restricted.size; attempt++) {
    await once(server.listen(requested, host), "listening");
    const { port } = server.address() as AddressInfo;
    // Preserve an explicit port. Only replace one assigned by the OS.
    if (requested || !restricted.has(port)) return port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  throw new Error("No browser-compatible HTTP port was assigned");
}
