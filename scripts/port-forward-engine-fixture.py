import concurrent.futures
import json
import socket
import socketserver
import sys
import threading


class StreamEcho(socketserver.BaseRequestHandler):
    def handle(self):
        while True:
            data = self.request.recv(16384)
            if not data:
                return
            self.request.sendall(data)


class DatagramEcho(socketserver.BaseRequestHandler):
    def handle(self):
        data, sock = self.request
        sock.sendto(data, self.client_address)


if sys.argv[1] == "target":
    listen = ("10.231.72.2", 8443)
    with socketserver.ThreadingTCPServer(listen, StreamEcho) as tcp:
        with socketserver.ThreadingUDPServer(listen, DatagramEcho) as udp:
            threading.Thread(target=tcp.serve_forever, daemon=True).start()
            udp.serve_forever()


def exchange(protocol, serial):
    is_tcp = protocol == "tcp"
    kind = socket.SOCK_STREAM if is_tcp else socket.SOCK_DGRAM
    data = (f"forwardmax-{serial:02d}".encode() * 80)[:1024]
    with socket.socket(socket.AF_INET, kind) as sock:
        sock.settimeout(3)
        sock.connect(("10.231.71.1", int(sys.argv[2])))
        sock.sendall(data)
        reply = bytearray()
        while len(reply) < len(data):
            chunk = sock.recv(len(data) - len(reply))
            if not chunk:
                break
            reply.extend(chunk)
        assert reply == data, (protocol, serial, reply)
        return len(data)


if sys.argv[1] == "blocked":
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(1)
        assert sock.connect_ex(("10.231.71.1", int(sys.argv[2]))) != 0
else:
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        for protocol in (sys.argv[3:] or ["tcp", "udp"]):
            sent = sum(executor.map(lambda serial: exchange(protocol, serial), range(8)))
            print(json.dumps({"protocol": protocol, "streams": 8, "bytesEachWay": sent}))
