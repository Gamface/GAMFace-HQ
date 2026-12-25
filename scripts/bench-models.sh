#!/bin/bash
# Compares local models for HQ's brain on this PC's Ollama: speed, how much fits on the graphics
# card, whether Jarvis-style JSON (routing and tool calls) comes back right, and a writing sample.
#   bash scripts/bench-models.sh                      # qwen3:14b vs gemma3:27b vs qwen3:30b
#   bash scripts/bench-models.sh qwen3:14b gemma3:27b # just these
# Missing models are pulled first (gemma3:27b ~17 GB, qwen3:30b ~19 GB). Run it while HQ and
# ComfyUI are idle, so they don't share the graphics card. The report goes to ~/hq-model-bench.md.
set -uo pipefail
OLLAMA="${OLLAMA_URL:-http://127.0.0.1:11435}"
MODELS=("$@")
[ ${#MODELS[@]} -eq 0 ] && MODELS=(qwen3:14b gemma3:27b qwen3:30b)
OUT="${BENCH_OUT:-$HOME/hq-model-bench.md}"
command -v python3 >/dev/null || { echo "Needs python3"; exit 1; }
curl -sf "$OLLAMA/api/tags" >/dev/null || { echo "Ollama isn't answering at $OLLAMA (set OLLAMA_URL)"; exit 1; }

python3 - "$OLLAMA" "$OUT" "${MODELS[@]}" <<'PY'
import json, sys, time, urllib.request

base, out, models = sys.argv[1], sys.argv[2], sys.argv[3:]

def call(path, body=None, timeout=1800):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"}, method="POST" if body is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")

def have(m):
    names = {x["name"] for x in call("/api/tags").get("models", [])}
    return m in names or f"{m}:latest" in names

def chat(m, messages, fmt=None, num_predict=400):
    body = {"model": m, "messages": messages, "stream": False, "think": False, "keep_alive": "2m",
            "options": {"num_ctx": 8192, "num_predict": num_predict, "temperature": 0.3}}
    if fmt:
        body["format"] = fmt
    t = time.time()
    try:
        r = call("/api/chat", body)
    except Exception:  # older Ollama or a model without the think switch
        body.pop("think", None)
        r = call("/api/chat", body)
    r["_wall"] = time.time() - t
    return r

ROUTE = [
    {"role": "system", "content": "You route a user's request to one agent: planner (chat, plans), coder (code), browser (web research), file (the user's notes), tools (studio music and pictures, books, Codex). Reply with JSON only: {\"agent\": \"<key>\", \"reason\": \"<a few words>\"}"},
    {"role": "user", "content": "Put lyrics on my All Blacks instrumental and sing them in a male rap voice."},
]
TOOL = [
    {"role": "system", "content": "You use tools. Installed: studio.add_vocals {song, lyrics?, style?}, studio.list_songs {}, books.list_books {}. Reply with JSON only: {\"tool\": \"server.name\", \"args\": {...}} or {\"answer\": \"...\"}."},
    {"role": "user", "content": "Sing new lyrics about loyalty over the song All Blacks, female soul singer."},
]
WRITE = [
    {"role": "system", "content": "You are a skilled novelist. Write vivid, specific prose."},
    {"role": "user", "content": "Write the opening 200 words of a cozy mystery set in a seaside barbershop at closing time."},
]

rows, samples = [], []
for m in models:
    print(f"== {m}", flush=True)
    if not have(m):
        print(f"   pulling {m} (this can take a while)", flush=True)
        try:
            call("/api/pull", {"model": m, "stream": False}, timeout=7200)
        except Exception as e:
            rows.append((m, f"couldn't pull: {e}", "", "", "", "", "")); continue
    try:
        w = chat(m, WRITE, num_predict=320)
        ps = call("/api/ps").get("models", [])
        mine = next((x for x in ps if x["name"] in (m, f"{m}:latest")), None)
        gpu = f"{round(100 * mine['size_vram'] / mine['size'])}% of {mine['size'] / 1024**3:.1f} GB" if mine and mine.get("size") else "?"
        tps = w.get("eval_count", 0) / max(1e-9, w.get("eval_duration", 0) / 1e9)
        first = (w.get("load_duration", 0) + w.get("prompt_eval_duration", 0)) / 1e9
        r = chat(m, ROUTE, fmt="json", num_predict=80)
        try:
            route_ok = json.loads(r["message"]["content"]).get("agent") == "tools"
        except Exception:
            route_ok = False
        t = chat(m, TOOL, fmt="json", num_predict=200)
        try:
            tj = json.loads(t["message"]["content"])
            tool_ok = tj.get("tool") == "studio.add_vocals" and "all blacks" in json.dumps(tj.get("args", {})).lower()
        except Exception:
            tool_ok = False
        rows.append((m, f"{tps:.1f}", f"{first:.1f}", gpu, "✅" if route_ok else "❌", "✅" if tool_ok else "❌", f"{w['_wall']:.0f}"))
        samples.append((m, w["message"]["content"].strip()))
        print(f"   {tps:.1f} tokens/s, GPU {gpu}, routing {'ok' if route_ok else 'wrong'}, tool call {'ok' if tool_ok else 'wrong'}", flush=True)
    except Exception as e:
        rows.append((m, f"failed: {e}", "", "", "", "", ""))

with open(out, "w") as f:
    f.write("# HQ model comparison\n\n")
    f.write("| Model | Tokens/s | First answer (s) | On the graphics card | Routing JSON | Tool call JSON | 320-token reply (s) |\n|---|---|---|---|---|---|---|\n")
    for r in rows:
        f.write("| " + " | ".join(r) + " |\n")
    f.write("\nTokens/s above ~15 feels interactive for Jarvis; Live talk wants ~25+. Both JSON checks must pass for the planner, router and tools roles.\n")
    for m, text in samples:
        f.write(f"\n## Writing sample: {m}\n\n{text}\n")
print(f"\nReport: {out}")
PY
