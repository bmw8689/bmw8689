import os, select, socket, sys

host, port = sys.argv[1], int(sys.argv[2])
p = socket.create_connection(("127.0.0.1", 18080), timeout=15)
p.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n".encode())
buf = b""
while b"\r\n\r\n" not in buf:
    d = p.recv(1)
    if not d:
        sys.exit(1)
    buf += d
if b" 200" not in buf.split(b"\r\n", 1)[0]:
    sys.exit(1)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
while True:
    r, _, _ = select.select([p, stdin_fd], [], [])
    if p in r:
        d = p.recv(65536)
        if not d:
            break
        os.write(stdout_fd, d)
    if stdin_fd in r:
        d = os.read(stdin_fd, 65536)
        if not d:
            break
        p.sendall(d)
p.close()
