#!/usr/bin/env python3
"""Tiny stdio MCP client for the Barbecue bridge. Usage: mcpcall.py list | mcpcall.py call <tool> '<json args>'"""
import json, subprocess, sys
p = subprocess.Popen([".dccs/bin/dccs", "bridge"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def send(m): p.stdin.write(json.dumps(m) + "\n"); p.stdin.flush()
def recv(i):
    while True:
        line = p.stdout.readline()
        if not line: sys.exit("bridge closed")
        m = json.loads(line)
        if m.get("id") == i: return m
send({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"cli","version":"1"}}})
recv(1); send({"jsonrpc":"2.0","method":"notifications/initialized"})
if sys.argv[1] == "list":
    send({"jsonrpc":"2.0","id":2,"method":"tools/list"}); r = recv(2)
    for t in r["result"]["tools"]:
        if len(sys.argv) < 3 or t["name"] == sys.argv[2]: print(json.dumps(t, indent=1))
else:
    send({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":sys.argv[2],"arguments":json.loads(sys.argv[3])}}); r = recv(2)
    res = r.get("result", r)
    for c in res.get("content", []): print(c.get("text", c))
    if res.get("isError"): sys.exit(1)
