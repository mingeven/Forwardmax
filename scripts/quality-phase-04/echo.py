import socket
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("10.74.2.2", 31000))
while True:
    data, peer = s.recvfrom(65535)
    s.sendto(data, peer)
