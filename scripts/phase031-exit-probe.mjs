import assert from "node:assert/strict";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";

const address = process.argv[2];
assert.ok(net.isIPv4(address), "fixture exit must bind its own IPv4 address");
const rows = Array.from({ length: 121 }, () => ({
  tcpBytes: 0, tcpSent: 0, tcpAccepted: 0, tcpAcceptedByPeer: {}, udpBytes: 0, udpSent: 0, peers: [],
}));

function observe(row, address) {
  assert.ok(net.isIPv4(address), "unexpected exit-side address family");
  if (!row.peers.includes(address)) row.peers.push(address);
}

await Promise.all(rows.flatMap((row, index) => {
  const port = 31_000 + index;
  const tcp = net.createServer(socket => {
    observe(row, socket.remoteAddress);
    row.tcpAccepted++;
    row.tcpAcceptedByPeer[socket.remoteAddress] = (row.tcpAcceptedByPeer[socket.remoteAddress] ?? 0) + 1;
    socket.on("error", () => {});
    socket.on("data", chunk => {
      row.tcpBytes += chunk.length;
      // The netem sentinel echoes full payloads. Other streams return a byte.
      const response = index === 2 || process.env.FORWARDMAX_QUALITY_ECHO === "1" ? chunk : Buffer.of(index);
      row.tcpSent += response.length;
      if (!socket.write(response)) {
        socket.pause();
        socket.once("drain", () => socket.resume());
      }
    });
  });
  const udp = dgram.createSocket("udp4");
  udp.on("message", (data, peer) => {
    observe(row, peer.address);
    row.udpBytes += data.length;
    udp.send(data, peer.port, peer.address, error => {
      if (error) throw error;
      row.udpSent += data.length;
    });
  });
  const ready = [once(tcp, "listening"), once(udp, "listening")];
  tcp.listen(port, address);
  udp.bind(port, address);
  return ready;
}));

http.createServer((request, response) => {
  if (request.method !== "GET" || request.url !== "/evidence") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rows));
}).listen(30999, address);
