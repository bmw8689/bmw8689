#!/usr/bin/env python3
import os, socket, sys, threading
host, port = sys.argv[1], int(sys.argv[2])
p = socket.create_connection(("127.0.0.1", 1055))
p.sendall(bytes([5, 1, 0]))
assert p.recv(2)[:1] == b"\x05"
p.sendall(bytes([5, 1, 0, 1]) + socket.inet_aton(host) + port.to_bytes(2, "big"))
assert p.recv(10)[1] == 0, "socks connect failed"
def pipe(r, w):
    try:
        while True:
            d = os.read(r, 65536) if isinstance(r, int) else r.recv(65536)
            if not d: break
            if isinstance(w, int):
                os.write(w, d)
            else:
                while d: d = d[w.send(d):]
    except Exception: pass
    finally:
        try:
            if isinstance(w, int): os.close(w)
            else: w.shutdown(socket.SHUT_WR)
        except Exception: pass
threading.Thread(target=pipe, args=(p, 1), daemon=True).start()
threading.Thread(target=pipe, args=(0, p), daemon=True).start()
threading.Event().wait()
