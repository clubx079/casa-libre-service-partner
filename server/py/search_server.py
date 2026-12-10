"""Tiny local web-search service backed by the open-source ddgs metasearch library.

GET /search?q=<query>&max=<n>  ->  [{"title", "url", "snippet"}]
GET /health                    ->  {"ok": true}

Bound to 127.0.0.1 only; started and supervised by the Node server.
"""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from ddgs import DDGS

BACKENDS = [b.strip() for b in os.environ.get("SEARCH_BACKENDS", "yahoo,bing,duckduckgo,brave").split(",") if b.strip()]


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/health":
            return self._send(200, {"ok": True})
        if url.path != "/search":
            return self._send(404, {"error": "not found"})
        params = parse_qs(url.query)
        query = (params.get("q") or [""])[0].strip()
        limit = min(int((params.get("max") or ["8"])[0]), 20)
        if not query:
            return self._send(400, {"error": "q is required"})
        # Try engines in order until one answers. Measured on a throttled home IP:
        # Yahoo answered 5/6 LinkedIn queries in ~1s, Bing was often connection-blocked,
        # Brave/DuckDuckGo/Mojeek returned nothing. Override with SEARCH_BACKENDS.
        errors = []
        for backend in BACKENDS:
            try:
                results = DDGS(timeout=8).text(query, max_results=limit, backend=backend)
            except Exception as e:  # ddgs raises when a backend returns nothing
                errors.append(f"{backend}: {str(e)[:80]}")
                continue
            if results:
                return self._send(200, [
                    {"title": r.get("title", ""), "url": r.get("href", ""), "snippet": r.get("body", ""), "engine": backend}
                    for r in results
                ])
        if all("No results" in e for e in errors):
            return self._send(200, [])
        return self._send(502, {"error": "; ".join(errors)[:300]})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5051
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"search helper listening on {port}", flush=True)
    server.serve_forever()
