"""Scheduled cycle (GitHub runner): send due queued emails, then scan mailbox inboxes.
Reads .github/queue2.enc (encrypted with ADMIN_TOKEN), writes .github/state.json (plain: ids and results only)
and .github/results.enc (encrypted inbox scan). Never prints email text or the token."""
import json, os, sys, time, datetime, subprocess, urllib.request, urllib.error
BASE = "https://applore-outreach-verify.vercel.app"
TOK = os.environ["ADMIN_TOKEN"]
CC = ["akshat.jain@applore.in", "satyam.applore@gmail.com"]
MAX_SENDS = 30

def api(path, obj):
    req = urllib.request.Request(BASE + path, data=json.dumps(obj).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "x-admin-token": TOK})
    try:
        with urllib.request.urlopen(req, timeout=90) as r: raw = r.read().decode()
    except urllib.error.HTTPError as e: raw = e.read().decode()
    try: return json.loads(raw)
    except Exception: return {"nonjson": True}

def dec(path):
    if not os.path.exists(path): return None
    r = subprocess.run(["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "env:ADMIN_TOKEN", "-in", path], capture_output=True)
    if r.returncode: print("decrypt failed for", path); sys.exit(1)
    return json.loads(r.stdout)

def enc(obj, path):
    subprocess.run(["openssl", "enc", "-aes-256-cbc", "-pbkdf2", "-pass", "env:ADMIN_TOKEN", "-out", path],
                   input=json.dumps(obj).encode(), env=os.environ, check=True)

now = datetime.datetime.utcnow()
state = json.load(open(".github/state.json")) if os.path.exists(".github/state.json") else {}
queue = dec(".github/queue2.enc") or []
blocked = False
sent = 0
for it in queue:
    if sent >= MAX_SENDS: break
    if it["id"] in state: continue
    if it.get("not_before") and now.isoformat() < it["not_before"]: continue
    # Window widened 23 Dec: GitHub schedules land at unpredictable times, so send in any run between 04:00 and 18:00 UTC
    # (08:00-22:00 Gulf time) on weekdays.
    if not (4 <= now.hour < 18): continue
    if it.get("weekdays_only", True) and now.weekday() > 4: continue
    p = {"account_id": it["account_id"], "to": it["to"], "cc": it.get("cc") or CC, "subject": it["subject"], "body": it["body"],
         "from_name": it["mailbox"], "first": it.get("kind", "first") == "first"}
    if it.get("thread_id"): p["thread_id"] = it["thread_id"]
    j = api("/api/send", p)
    if j.get("nonjson"):
        print(it["id"], "non-JSON (checkpoint?), stopping sends"); blocked = True; break
    ok = bool(j.get("ok"))
    err = j.get("error") or ""
    print(it["id"], "OK" if ok else "FAILED", j.get("message_id") or err, flush=True)
    if ok or "cap" in err or "already" in err or "forbidden" in err:
        state[it["id"]] = {"ok": ok, "message_id": j.get("message_id"), "thread_id": j.get("thread_id"), "err": err, "at": now.isoformat() + "Z"}
    sent += 1
    time.sleep(75)
json.dump(state, open(".github/state.json", "w"), indent=1)

res = {"at": datetime.datetime.utcnow().isoformat() + "Z", "blocked": blocked, "threads": []}
for a in range(1, 51):
    d = api("/api/inbox", {"account_id": a, "q": "in:anywhere newer_than:3d -from:me -category:promotions -category:social"})
    for t in d.get("threads", []) if isinstance(d, dict) else []:
        for m in t.get("messages", [])[-1:]:
            f = (m.get("from") or "")
            if "google" in f.lower() and "mailer" not in f.lower(): continue
            res["threads"].append({"account_id": a, "thread_id": t.get("id"), "from": f, "to": m.get("to"), "subject": m.get("subject"),
                                   "date": m.get("date"), "body": (m.get("body") or "")[:1500]})
    time.sleep(1)
enc(res, ".github/results.enc")
print("sent", sent, "threads", len(res["threads"]))
