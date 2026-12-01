"""Grades the coding answers for Jarvis's models.compare (openset: true).

Runs model-written Python, so it lives in its own locked-down container (docker-compose.yml: bench-grader):
no internet, read-only filesystem, no capabilities, memory and process caps. Only the harness can reach it.

The grading itself is openset-llm's own bench/evaluate.py (mounted read-only from OPENSET_BENCH), so the scores
mean the same as theirs: the code block that defines the entry point, a top-level __main__ demo cut, the problem's
tests appended, `python3 -I` in a fresh temp dir with a 10 s timeout and a 2 GB memory cap. Two grades per answer:
`pass` (sanitized: the model's own example asserts and prints don't count) and `pass_raw` (exactly as written).

    POST /grade {"problem": {"entry_point", "src_prompt", "test"}, "text": "<the model's reply>"}
      -> {"pass": bool, "err": str, "pass_raw": bool, "err_raw": str}
    GET /health
"""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

BENCH = os.environ.get("OPENSET_BENCH", "/openset-bench")
PORT = int(os.environ.get("PORT", "3070"))
MAX_BODY = 1_000_000

sys.path.insert(0, BENCH)
try:
    import evaluate  # openset-llm's bench/evaluate.py
except ImportError as e:  # the bench folder isn't mounted: say so on every request
    evaluate = None
    MISSING = f"openset-llm's bench/evaluate.py isn't at {BENCH} ({e}): set OPENSET_BENCH_DIR in .env"


class Handler(BaseHTTPRequestHandler):
    def reply(self, code: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        if self.path != "/health":
            return self.reply(404, {"error": "not found"})
        self.reply(200 if evaluate else 503, {"ok": bool(evaluate), **({} if evaluate else {"error": MISSING})})

    def do_POST(self) -> None:
        if self.path != "/grade":
            return self.reply(404, {"error": "not found"})
        if not evaluate:
            return self.reply(503, {"error": MISSING})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self.reply(413, {"error": f"body must be 1 to {MAX_BODY} bytes"})
        try:
            body = json.loads(self.rfile.read(n))
            p = body["problem"]
            problem = {k: str(p.get(k) or "") for k in ("entry_point", "src_prompt", "test")}
            text = str(body["text"])
        except (ValueError, KeyError, TypeError, AttributeError):
            return self.reply(400, {"error": 'send {"problem": {"entry_point", "src_prompt", "test"}, "text"}'})
        if not problem["test"]:
            return self.reply(400, {"error": "the problem has no tests"})
        ok, err = evaluate.run(evaluate.program(problem, text, True))
        ok_raw, err_raw = evaluate.run(evaluate.program(problem, text, False))
        self.reply(200, {"pass": ok, "err": err, "pass_raw": ok_raw, "err_raw": err_raw})

    def log_message(self, fmt: str, *args) -> None:  # one line per request is plenty
        sys.stderr.write("%s\n" % (fmt % args))


if __name__ == "__main__":
    # One request at a time: the harness grades in turn, and evaluate.run forks
    print(f"bench-grader on :{PORT}, grading with {BENCH}/evaluate.py" if evaluate else MISSING, flush=True)
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
