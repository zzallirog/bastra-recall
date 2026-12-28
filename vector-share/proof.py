#!/usr/bin/env python3
"""Proof on real daemons over a real SMB share. Run as root: python3 -I proof.py [section ...]
About two and a half minutes: one section waits for the reconcile of a normal minute, one writes 100,000 vectors.
Needs smbd, mount.cifs, strace, lsof, and two built checkouts: the branch with the journal in PROOF_REPO (default
work/repo beside this script) and the one it is based on, feat/vector-rows, in PROOF_BASE (default work/base)."""
import base64, calendar, collections, concurrent.futures as cf, hashlib, http.server, itertools, json, os, random, re, shutil
import signal, struct, subprocess, sys, threading, time, traceback, urllib.request, zlib

HERE = os.path.dirname(os.path.abspath(__file__))
WORK, REPO, BASE = (os.path.join(HERE, "work", d) for d in ("proof", "repo", "base"))
REPO = os.path.abspath(os.environ.get("PROOF_REPO", REPO)) # also for a broken copy, to see that a check notices
BASE = os.path.abspath(os.environ.get("PROOF_BASE", BASE))
USER, SMB_PORT, PORTS, ASKED = os.environ.get("SUDO_USER") or os.environ.get("PROOF_USER") or "nobody", 18445, iter(range(18320, 18440)), itertools.count()
BEGAN = time.time()
lock, results, procs, mounts = threading.Lock(), [], [], []

if not os.environ.get("PROOF_SCOPED"):
    os.environ["PROOF_SCOPED"] = "1"
    os.execvp("systemd-run", ["systemd-run", "--scope", "-q", "--nice=10", "-p", "IOWeight=1", sys.executable, "-I", os.path.abspath(__file__), *sys.argv[1:]])

def check(name, ok, note=""):
    with lock:
        results.append((name, bool(ok)))
        print(f"{time.time() - BEGAN:4.0f}s " + ("ok   " if ok else "FAIL ") + name + (f"  [{note}]" if note else ""), flush=True)

def sh(*cmd, ok=True, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if ok and r.returncode: raise RuntimeError(f"{cmd}: {r.stderr or r.stdout}")
    return r

def wait(cond, what, limit=60):
    end = time.time() + limit
    while time.time() < end:
        v = cond()
        if v: return v
        time.sleep(0.05)
    raise RuntimeError("timeout: " + what)

# ---- the model: counts note texts per machine; a query word only it can match with a note word
class Stub(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    seen, delay, meaning, twist = collections.defaultdict(list), {}, {}, {}
    def log_message(self, *a): pass
    def answer(self, data):
        body = json.dumps(data).encode()
        self.send_response(200); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.answer({"version": "0.0.0", "models": []})
    def do_POST(self):
        machine = self.path.split("/")[1]
        req = json.loads(self.rfile.read(int(self.headers["content-length"])))
        texts = req.get("input") or []
        texts = [texts] if isinstance(texts, str) else texts
        notes = [w for t in texts for w in re.findall(r"\bn[0-9a-f]{12}\b", t)[:1]]
        with lock: Stub.seen[machine] += notes
        if notes and Stub.delay.get(machine): time.sleep(Stub.delay[machine])
        dim = DIMS.get(machine, 64)
        try: self.answer({"embeddings": [self.vector(t, dim, req["model"].split(":")[0], Stub.twist.get(machine)) for t in texts]})
        except BrokenPipeError: pass
    def vector(self, text, dim, model, twist=None):
        word = next(iter(re.findall(r"\b[nq][0-9a-f]{12}\b", text)), text)
        word = Stub.meaning.get(word, word)
        of = lambda name: struct.unpack(f"<{dim}h", hashlib.shake_256((name + word).encode()).digest(dim * 2))
        return [round((x + (y * 0.25 if twist else 0)) / 32768, 5) for x, y in zip(of(model), of(twist or model))]
DIMS = {}
class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    def handle_error(self, *a): pass # a killed daemon
    request_queue_size = 256
stub = Server(("127.0.0.1", 0), Stub)
threading.Thread(target=stub.serve_forever, daemon=True).start()

def words(key):
    n = "n" + hashlib.md5(key.encode()).hexdigest()[:12]
    q = "q" + hashlib.md5(b"ask" + key.encode()).hexdigest()[:12]
    Stub.meaning[q] = n
    return n, q

def note(folder, i, rev=0, tag=""):
    n, _ = words(f"{tag}{i}.{rev}")
    text = f"---\nid: note-{i}\ntitle: {n}\ntype: lesson\nsummary: s\ntopic_path: [t]\ntags: [t]\nscope: t\nrecall_when: [w]\ncreated: 2026-05-01\nupdated: 2026-05-01\n---\n\nbody\n"
    path = os.path.join(folder, f"note-{i}.md")
    with open(path, "w") as f: f.write(text)
    if os.stat(path).st_uid == 0: os.chown(path, UID, GID)

# ---- the share
import pwd
UID, GID = pwd.getpwnam(USER).pw_uid, pwd.getpwnam(USER).pw_gid
def mkdir(path):
    os.makedirs(path, exist_ok=True); os.chown(path, UID, GID); return path

class Smb:
    all = []
    """smbd with its own configuration on 127.0.0.1."""
    def __init__(self, name, port, folder):
        self.dir, self.port = mkdir(f"{WORK}/smb-{name}"), port
        dirs = "".join(f"  {k} = {self.dir}\n" for k in ("private dir", "lock directory", "state directory", "cache directory", "pid directory", "ncalrpc dir"))
        with open(f"{self.dir}/smb.conf", "w") as f:
            f.write(f"[global]\n  server role = standalone\n  interfaces = 127.0.0.1\n  bind interfaces only = yes\n  smb ports = {port}\n  disable netbios = yes\n  map to guest = bad user\n  load printers = no\n  log file = {self.dir}/log\n{dirs}"
                    f"[share]\n  path = {folder}\n  guest ok = yes\n  read only = no\n  force user = {USER}\n")
        self.start(); Smb.all.append(self)
    def start(self):
        self.p = subprocess.Popen(["smbd", "-F", "--no-process-group", "-s", f"{self.dir}/smb.conf"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        with lock: procs.append(self.p)
        def up():
            import socket
            with socket.socket() as s: return s.connect_ex(("127.0.0.1", self.port)) == 0
        wait(up, "smbd")
    def kill(self):
        for pid in sh("pgrep", "smbd", ok=False).stdout.split(): # its children have other process groups
            try: mine = f"{self.dir}/".encode() in open(f"/proc/{pid}/cmdline", "rb").read() or any(self.dir in os.readlink(f"/proc/{pid}/fd/{f}") for f in os.listdir(f"/proc/{pid}/fd"))
            except OSError: continue
            if mine: os.kill(int(pid), signal.SIGKILL)
        self.p.wait()

def mount(name, port, extra=""):
    at = mkdir(f"{WORK}/mnt/{name}")
    sh("mount", "-t", "cifs", "//127.0.0.1/share", at, "-o", f"guest,port={port},uid={UID},gid={GID},nosharesock,soft,vers=3.1.1,echo_interval=2{extra}")
    with lock: mounts.append(at)
    return at

class Machine:
    def __init__(self, name, vault, repo=REPO, env=None, trace=False, model="stub-model"):
        self.name, self.vault, self.repo, self.trace = name, vault, repo, trace
        self.home, self.port = mkdir(f"{WORK}/home/{name}"), next(PORTS)
        self.env = {"PATH": "/usr/bin", "HOME": self.home, "BASTRA_VAULT_PATH": vault, "BASTRA_HTTP_PORT": str(self.port),
            "BASTRA_EMBEDDING_PROVIDER": "ollama", "BASTRA_EMBEDDING_MODEL": model, "BASTRA_EMBEDDING_DIM": str(DIMS.get(name, 64)),
            "BASTRA_OLLAMA_URL": f"http://127.0.0.1:{stub.server_address[1]}/{name}", "BASTRA_UPDATE_CHECK": "off", "BASTRA_TELEMETRY": "0",
            "BASTRA_EVIDENCE_GATE": "0", "BASTRA_TRIGGER_EXPAND": "0", "BASTRA_DAEMON_IDLE_SHUTDOWN_MS": "0",
            "BASTRA_VAULT_RECONCILE_MS": "0", "BASTRA_VECTOR_SHARE": "1", "BASTRA_VECTOR_DB": "local", **(env or {})}
        self.env = {k: v for k, v in self.env.items() if v is not None}
    def start(self, up=True):
        cmd = ["node", f"{self.repo}/packages/daemon/dist/index.js"]
        if self.trace: cmd = ["strace", "-f", "-qq", "-y", "--seccomp-bpf", "-e", "trace=openat,open,creat", "-o", f"{WORK}/{self.name}.strace"] + cmd
        self.log = open(f"{WORK}/{self.name}.log", "ab")
        self.p = subprocess.Popen(cmd, env=self.env, user=USER, group=USER, extra_groups=[], cwd=self.home, stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log, start_new_session=True)
        with lock: procs.append(self.p)
        if up: wait(lambda: self.health(quiet=True), f"{self.name} up", 60)
        return self
    def pids(self):
        return [int(x) for x in sh("pgrep", "-g", str(self.p.pid), "-x", "node|MainThread", ok=False).stdout.split()]
    def stop(self, sig=signal.SIGTERM):
        if sig == signal.SIGKILL: os.killpg(self.p.pid, sig)
        else: [os.kill(p, sig) for p in self.pids()]
        self.p.wait(30)
    def call(self, path, body=None, limit=15):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", None if body is None else json.dumps(body).encode(), {"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=limit) as r: return json.loads(r.read())
    def health(self, quiet=False):
        try: return self.call("/health")
        except Exception:
            if quiet: return None
            raise
    def store(self): return self.health()["vector_store"]
    def rows(self, n): wait(lambda: self.store()["rows"] == n, f"{self.name}: {n} rows, has {self.store()}")
    def sees(self, i, rev=0, tag=""):
        """The note comes first for a word that only its vector knows. Recall keeps the answer to one question for
        30 s, so each question is a new one."""
        hits = self.call("/api/v1/recall", {"query": f"{words(f'{tag}{i}.{rev}')[1]} z{next(ASKED)}", "k": 3})["hits"]
        return bool(hits) and hits[0]["id"] == f"note-{i}"
    def hint(self, i, rev=0, tag=""):
        """The search of the hooks, for a word of the note. It answers from memory. The recall tool reads every hit
        again from the folder and hides what it cannot read: a private note must not come out of an old copy."""
        hits = self.call("/hook/recall", {"query": words(f"{tag}{i}.{rev}")[0], "k": 3}, 60)["hits"]
        return bool(hits) and hits[0]["id"] == f"note-{i}"
    def told(self, i, rev, tag=""):
        """For a failure: what this machine has of the note, and what the folder has."""
        by = lambda word: [h["id"] for h in self.call("/api/v1/recall", {"query": f"{word} z{next(ASKED)}", "k": 1})["hits"]]
        n, q = words(f"{tag}{i}.{rev}"); n0, q0 = words(f"{tag}{i}.{rev - 1}")
        return {"title": by(n), "vector": by(q), "old title": by(n0), "old vector": by(q0), "file is new": n in open(f"{self.vault}/note-{i}.md").read(), **self.health()["vector_store"]}
    def count(self):
        with lock: return len(Stub.seen[self.name])
    def reconcile(self): self.call(COUNT_PATH, limit=60)

COUNT_PATH = re.search(r'"(/[^"]+)"[^\n]*handleVaultCount', open(f"{REPO}/packages/daemon/src/http-local-routes.ts").read()).group(1)

def journals(vault):
    d = f"{vault}/.bastra/vector-journal"
    return sorted(f"{d}/{n}" for n in os.listdir(d)) if os.path.isdir(d) else []
def lines(vault):
    """Whole records and damaged lines of all journals."""
    good, bad = [], 0
    for path in journals(vault):
        with open(path, "rb") as f: parts = f.read().split(b"\n")
        for line in parts[:-1]:
            if len(line) > 9 and line[:8] == b"%08x" % zlib.crc32(line[9:]): good.append(line)
            else: bad += 1
        bad += bool(parts[-1])
    return good, bad

def calm(vault):
    """Until nothing has been added to the journals for a second."""
    last, since = None, time.time()
    while time.time() - since < 1:
        now = [(p, os.path.getsize(p)) for p in journals(vault) if os.path.exists(p)]
        if now != last: last, since = now, time.time()
        time.sleep(0.05)

def pair(name, n, dim=64, **kw):
    """A shared folder of its own on the server, seen through two mounts."""
    real = mkdir(f"{WORK}/share/{name}")
    for i in range(n): note(real, i, tag=name)
    out = []
    for side in "ab":
        DIMS[f"{name}-{side}"] = dim
        out.append(Machine(f"{name}-{side}", f"{WORK}/mnt/{side}/{name}", **kw))
    return real, *out

def notice(machines, cond, what):
    """The reconcile of these machines at the same time, once a second: a client keeps file attributes for a while."""
    def once():
        t = [threading.Thread(target=m.reconcile) for m in machines]; [k.start() for k in t]; [k.join() for k in t]
        end = time.time() + 1
        while time.time() < end:
            if cond(): return True
            time.sleep(0.05)
    wait(once, what)

# ---- sections
def s_share():
    real, a, b = pair("main", 300, trace=True)
    a.start(); a.rows(300); wait(lambda: len(lines(real)[0]) == 300, "300 lines")
    b.start(); b.rows(300)
    check("A embedded 300 notes, B started and embedded two, to check the journal of A", a.count() == 300 and b.count() == 2, f"A {a.count()}, B {b.count()}")
    told = lambda m: m.store()["share"]
    wait(lambda: told(b)["others"][0]["fits"] is not None, "count on B")
    sb, sa = told(b), told(a); o = sb["others"][0]
    check("/health counts the exchange", (sa["taken"], sa["embedded"], sa["others"]) == (0, 300, []) and (sb["taken"], sb["embedded"]) == (300, 0) and (o["records"], o["fits"], o["error"]) == (300, 300, None)
          and abs(calendar.timegm(time.strptime(o["last_write_at"][:19], "%Y-%m-%dT%H:%M:%S")) - time.time()) < 60, f"B took {sb['taken']}, made {sb['embedded']}; {o}")
    ask = random.sample(range(300), 40)
    same = sum([h["id"] for h in m1["hits"]] == [h["id"] for h in m2["hits"]] and m1["hits"][0]["id"] == f"note-{i}"
               for i in ask for q in [{"query": words(f"main{i}.0")[1], "k": 5}] for m1, m2 in [(a.call("/api/v1/recall", q), b.call("/api/v1/recall", q))])
    check("the search on B gives the same notes in the same order", same == 40, f"{same} of 40 queries")
    for me, other, i in ((b, a, 7), (a, b, 8)):
        x, y, n = me.count(), other.count(), len(lines(real)[0])
        note(me.vault, i, 1, "main"); me.reconcile()
        wait(lambda: len(lines(real)[0]) == n + 1, "line of the edit")
        notice([other], lambda: other.sees(i, 1, "main"), "edit on the other side")
        first = me is b # A meets the journal of B now
        check(f"an edit on {me.name[-1].upper()} is found on {other.name[-1].upper()}, which embeds " + ("one text to check the new journal" if first else "0"), me.count() == x + 1 and other.count() == y + first, f"{other.count() - y}")
    # different notes at the same time
    x, y, n = a.count(), b.count(), len(lines(real)[0])
    def edit(m, ids):
        for i in ids: note(m.vault, i, 2, "main") # its own watcher sees what is written here
    t = [threading.Thread(target=edit, args=(m, ids)) for m, ids in ((a, range(20, 60)), (b, range(60, 100)))]
    [k.start() for k in t]; [k.join() for k in t]
    wait(lambda: len(lines(real)[0]) >= n + 80, "80 lines")
    notice([a, b], lambda: all(m.sees(i, 2, "main") for m in (a, b) for i in range(20, 100)), "edits on both")
    lost = sum(not m.sees(i, 2, "main") for m in (a, b) for i in range(20, 100))
    made = a.count() - x + b.count() - y
    check("80 different notes edited on both at once: none lost, one embedding each", lost == 0 and made == 80, f"lost {lost}, embedded {made}")
    # the same note at the same time
    x = a.count() + b.count()
    Stub.delay.update({"main-a": 0.3, "main-b": 0.3})
    for r in range(3, 8):
        # A third computer: what is written on the server itself, past SMB, does not end the caches of the clients.
        note(f"{WORK}/mnt/c/main", 5, r, "main"); time.sleep(2.2) # until neither trusts its old attributes
        try: notice([a, b], lambda: a.sees(5, r, "main") and b.sees(5, r, "main"), "raced edit")
        except RuntimeError:
            for m in (a, b): print(f"raced edit {r} on {m.name}:", m.told(5, r, "main"))
            raise
    made = a.count() + b.count() - x
    check("5 races for one note: at most one extra embedding each", 5 <= made <= 10, f"{made} embeddings for 5 edits")
    held = sh("lsof", "-nP", "-p", ",".join(map(str, a.pids() + b.pids())), ok=False).stdout
    bad = [l for l in held.splitlines() if "/mnt/" in l and re.search(r"\.db|sqlite|\.lock", l)]
    a.stop(); b.stop()
    writers, opened, sqlite = collections.defaultdict(set), 0, []
    for m in (a, b):
        for l in open(f"{WORK}/{m.name}.strace", errors="replace"):
            if not re.search(rf'"{re.escape(WORK)}/mnt/[^"]*"', l): continue # also skips the second half of a split line
            opened += 1
            p = re.search(r'"([^"]+)"', l).group(1)
            if re.search(r"\.db(-wal|-shm|\.lock|$)|sqlite", p): sqlite.append(p)
            if "vector-journal/" in p and re.search(r"O_WRONLY|O_RDWR|O_APPEND", l): writers[os.path.basename(p)].add(m.name)
    check("no SQLite file on the share was opened (lsof and strace)", not bad and not sqlite and opened > 300, f"{opened} opens on the share")
    check("every journal has one writing process", len(writers) == 2 and all(len(w) == 1 for w in writers.values()), f"{len(writers)} journals")

def s_default_interval():
    """Nothing helps B along: the normal mount and reconcile, edits spread over most of a minute."""
    real, a, b = pair("minute", 60, env={"BASTRA_VAULT_RECONCILE_MS": None})
    a.start(); a.rows(60); wait(lambda: len(lines(real)[0]) == 60, "60 lines"); b.start(); b.rows(60)
    x, y = a.count(), b.count()
    for i in range(50): note(a.vault, i, 1, "minute"); time.sleep(0.8)
    wait(lambda: all(b.sees(i, 1, "minute") for i in range(50)), "edits on B", 130)
    ours, extra = a.count() - x, b.count() - y
    check("default settings: 50 edits on A within 40 s arrive on B", ours == 50 and extra <= 3, f"A embedded {ours}, B {extra}")
    a.stop(); b.stop()

def s_kill():
    real, a, b = pair("kill", 60, dim=1024)
    a.start(); a.rows(60)
    kills, torn, mid = 0, 0, 0
    for r in range(1, 21):
        size = sum(map(os.path.getsize, journals(real)))
        for i in range(60): note(a.vault, i, r, "kill")
        threading.Thread(target=lambda: a.health(quiet=True) and urllib_quiet(a)).start()
        end = time.time() + 20
        while sum(os.path.getsize(p) for p in journals(real) if os.path.exists(p)) == size and time.time() < end: time.sleep(0.0005)
        time.sleep(random.random() * 0.02)
        a.stop(signal.SIGKILL); kills += 1
        torn = max(torn, lines(real)[1]); mid += len(lines(real)[0]) % 60 != 0
        a.start()
    a.reconcile(); wait(lambda: all(a.sees(i, 20, "kill") for i in range(60)), "all after the kills")
    words_now = {i: words(f"kill{i}.20") for i in range(60)}
    wait(lambda: a.store()["share"]["last_error"] is None and a.store()["rows"] == 60, "calm"); time.sleep(1)
    b.start(); b.rows(60)
    check("20 times kill -9 while a journal is written: B takes all 60 notes and embeds only the check", kills == 20 and b.count() == 2 and all(b.sees(i, 20, "kill") for i in words_now), f"{mid} kills inside a batch, {torn} torn lines at most")
    a.stop(); b.stop()
def urllib_quiet(m):
    try: m.reconcile()
    except Exception: pass

def outage(name, title, broken, healed, prepare=None, smb=None, dim=64):
    """Vectors are under way when the folder fails; the local database goes on, the journal catches up."""
    port = SMB_PORT
    if prepare: prepare(f"{WORK}/share/{name}")
    real, a, b = pair(name, 40, dim=dim)
    if smb: port = smb(real)
    own = lambda: mount(f"{name}-own", port, ",actimeo=0")
    a.vault = a.env["BASTRA_VAULT_PATH"] = (own() if smb else own() + f"/{name}")
    a.env["BASTRA_VAULT_RECONCILE_MS"] = "1000"
    if smb: b.vault = b.env["BASTRA_VAULT_PATH"] = mount(f"{name}-other", port)
    a.start(); a.rows(40); wait(lambda: len(lines(real)[0]) == 40, "40 lines")
    Stub.delay[a.name] = 1.5
    x = a.count()
    for i in range(5): note(a.vault, i, 1, name)
    wait(lambda: a.count() == x + 5, "embedding under way")
    broken(a, real)
    slowest = 0
    def asked():
        nonlocal slowest
        t = time.time(); h = a.call("/health", None, 60); slowest = max(slowest, time.time() - t)
        return h
    wait(lambda: asked()["vector_store"]["share"]["last_error"], "error in /health", 60)
    error, before = asked()["vector_store"]["share"]["last_error"], len(lines(real)[0])
    time.sleep(3) # more than two reconciles with the folder gone
    t = time.time(); found = a.hint(3, 1, name) and a.hint(30, 0, name); took = (time.time() - t) / 2
    h = asked(); local = h["vector_store"]["last_error"] is None and h["vector_store"]["rows"] == 40 and h["vault_size"] == 40
    made = a.count() # watcher and reconcile can both report an edit while the model works on it
    healed(a, real, own)
    wait(lambda: a.store()["share"]["last_error"] is None and len(lines(real)[0]) >= 45, "caught up", 90)
    b.start(); b.rows(40)
    kept = a.count() == made and all(a.sees(i, 1, name) for i in range(5)) and a.sees(30, 0, name)
    parts = {"A embeds nothing again": kept, "cut off before all was written": before < 45, "search": found, "local database": local, "B embeds only the check": b.count() == 2, "B finds": all(b.sees(i, 1, name) for i in range(5))}
    ok = all(parts.values())
    if not ok: print(name, parts, before, b.count(), "A embedded", a.count() - x, "of 5, finds", [i for i in (0, 1, 2, 3, 4) if a.sees(i, 1, name)], a.sees(30, 0, name))
    check(f"{title}: search answers, /health says why, the journal catches up, B takes all", ok, f"search {took*1000:.0f} ms, /health {slowest*1000:.0f} ms at most; {re.sub(r'/[^ ,]*/', '', error)[:70]}")
    a.stop(); b.stop()

def s_unmount():
    def broken(a, real):
        at = a.vault.rsplit("/", 1)[0]; sh("umount", "-l", at)
    outage("away", "folder unmounted", broken, lambda a, real, own: own())
def s_readonly():
    at = lambda a: a.vault.rsplit("/", 1)[0]
    outage("frozen", "folder read-only", lambda a, r: sh("mount", "-o", "remount,ro", at(a)), lambda a, r, own: sh("mount", "-o", "remount,rw", at(a)))
def s_full():
    def small(real):
        mkdir(real); sh("mount", "-t", "tmpfs", "-o", f"size=2m,uid={UID},gid={GID}", "tmpfs", real)
        with lock: mounts.append(real)
    def fill(a, real):
        with open(f"{real}/filler", "wb", buffering=0) as f:
            try:
                while True: f.write(b"x" * 512)
            except OSError: pass
    outage("full", "no space left", fill, lambda a, r, own: os.unlink(f"{r}/filler"), small, dim=1024)
def s_server():
    box = {}
    def smb(real): box["s"] = Smb("second", SMB_PORT + 1, real); return SMB_PORT + 1
    outage("server", "server killed", lambda a, r: box["s"].kill(), lambda a, r, own: box["s"].start(), None, smb)

def s_shrink():
    real, a, b = pair("shrink", 60)
    a.start(); a.rows(60); wait(lambda: len(lines(real)[0]) == 60, "60 lines"); b.start(); b.rows(60)
    note(b.vault, 59, 9, "shrink"); b.reconcile(); wait(lambda: len(journals(real)) == 2, "journal of B")
    mine = [p for p in journals(real) if len(open(p).readlines()) == 60][0]
    other = [p for p in journals(real) if p != mine][0]
    top, r = 60, 0
    while os.path.exists(mine) and r < 12:
        r += 1
        n = a.count()
        for i in range(59): note(a.vault, i, r, "shrink")
        a.reconcile(); wait(lambda: a.count() >= n + 59 and a.sees(58, r, "shrink"), "edits"); calm(real)
        top = max(top, len(lines(real)[0]))
    left = len(lines(real)[0])
    notice([b], lambda: b.sees(58, r, "shrink"), "edits on B")
    fresh = Machine("shrink-c", b.vault); fresh.start(); fresh.rows(60)
    ok = not os.path.exists(mine) and os.path.exists(other) and left < top and b.count() == 3 and fresh.count() == 3 # the oldest and the newest of each journal, and the edit on B
    check("A shortened its journal; B and a new machine embedded nothing again", ok, f"{top} -> {left} lines, checks: B {b.count() - 1}, new machine {fresh.count()}")
    [m.stop() for m in (a, b, fresh)]

def s_model():
    real, a, b = pair("model", 50)
    b.env["BASTRA_EMBEDDING_MODEL"] = "another-model"
    a.start(); a.rows(50); wait(lambda: len(lines(real)[0]) == 50, "50 lines"); b.start(); b.rows(50)
    wait(lambda: len(lines(real)[0]) == 100, "100 lines")
    ok = b.count() == 50 and b.sees(3, 0, "model") and a.sees(3, 0, "model")
    a.stop(); a.start(); a.rows(50)
    check("another model on B takes no vector of A", ok and a.count() == 50, f"B embedded {b.count()}, A after a restart 0 more")
    a.stop(); b.stop()

def s_name():
    """The same model under another name: nothing fits, and nothing else is wrong."""
    real, a, b = pair("name", 50)
    b.env["BASTRA_EMBEDDING_MODEL"] = "stub-model:latest"
    a.start(); a.rows(50); wait(lambda: len(lines(real)[0]) == 50, "50 lines"); b.start(); b.rows(50)
    wait(lambda: len(lines(real)[0]) == 100, "100 lines"); s = b.store()["share"]
    ok = s["taken"] == 0 and s["embedded"] == 50 == b.count() and s["last_error"] is None and "0 of its 50" in (s["others"][0]["error"] or "") and "stub-model/64" in s["others"][0]["error"] and "stub-model%3Alatest" in s["others"][0]["error"]
    check("B has another name for the same model: /health says that nothing fits and why", ok, str(s["others"][0]["error"]))
    a.stop(); b.stop()

def s_build():
    """The same name, nearly the same vectors, as from 4-bit weights."""
    real, a, b = pair("build", 50)
    Stub.twist[b.name] = "another build"
    a.start(); a.rows(50); wait(lambda: len(lines(real)[0]) == 50, "50 lines"); b.start(); b.rows(50)
    wait(lambda: len(lines(real)[0]) == 100, "100 lines"); s = b.store()["share"]
    ok = b.count() == 52 and s["taken"] == 0 and "another build" in (s["others"][0]["error"] or "") and all(b.sees(i, 0, "build") for i in range(0, 50, 7))
    check("the same model name with other vectors on B: found out with two texts, none is taken", ok, f"agreement {s['others'][0]['agreement']:.3f}, B embedded {b.count()}")
    x = a.count(); note(b.vault, 7, 1, "build"); b.reconcile(); wait(lambda: len(lines(real)[0]) == 101, "line of the edit")
    notice([a], lambda: a.sees(7, 1, "build"), "edit on A"); s = a.store()["share"]
    check("and no vector of B gets into A", a.count() == x + 2 and s["taken"] == 0 and s["others"][0]["error"], f"A embedded {a.count() - x}: the check and the edit")
    c = Machine("build-c", f"{WORK}/mnt/c/build"); c.start(); c.rows(50); s = c.store()["share"]
    check("a third machine like A takes from A and not from B", s["taken"] == 50 and s["embedded"] == 0 and c.count() <= 4 and all(c.sees(i, int(i == 7), "build") for i in range(0, 50, 7)), f"took {s['taken']}")
    [m.stop() for m in (a, b, c)]

def s_format():
    """The next form of the text for the model, as a copy of the build with that one change."""
    other = f"{WORK}/repo-format"
    sh("bash", "-c", 'mkdir -p "$2" && cd "$1" && cp -a --reflink=auto package.json node_modules packages "$2"', "-", REPO, other)
    path = f"{other}/packages/core/dist/embed-input.js"
    code = open(path).read()
    code, one = re.subn(r'(EMBED_INPUT_FORMAT = )"raw"', r'\1"titled"', code)
    code, two = re.subn(r"return (parts\.filter)", r'return "title: " + \1', code)
    if one + two != 2: raise RuntimeError("the place of the input format has moved")
    with open(path, "w") as f: f.write(code)
    real, a, b = pair("format", 50); b.repo = other
    a.start(); a.rows(50); wait(lambda: len(lines(real)[0]) == 50, "50 lines"); b.start(); b.rows(50)
    wait(lambda: len(lines(real)[0]) == 100, "100 lines"); s = b.store()["share"]
    ok = b.count() == 50 and s["taken"] == 0 and "%2Btitled/64" in (s["others"][0]["error"] or "")
    x = a.count(); note(b.vault, 7, 1, "format"); b.reconcile(); wait(lambda: len(lines(real)[0]) == 101, "line of the edit")
    notice([a], lambda: a.sees(7, 1, "format"), "edit on A")
    check("two forms of the input text: neither machine takes a vector of the other", ok and a.count() == x + 1 and a.store()["share"]["taken"] == 0, f"B embedded {b.count() - 1}, A {a.count() - x} for the edit on B")
    a.stop(); b.stop()

def s_default():
    """The same work with the previous build and with this one, without the new variables."""
    def run(kind, repo, db):
        name = f"plain-{kind}-{db or 'json'}"
        vault = mkdir(f"{WORK}/plain/{name}")
        for i in range(30): note(vault, i, tag="plain")
        m = Machine(name, vault, repo=repo, env={"BASTRA_VECTOR_SHARE": None, "BASTRA_VECTOR_DB": db}).start()
        m.rows(30); note(vault, 3, 1, "plain"); m.reconcile(); wait(lambda: m.sees(3, 1, "plain"), "edit"); time.sleep(2)
        store = m.store()
        hits = [[(h["id"], h["score"]) for h in m.call("/api/v1/recall", {"query": words(f"plain{i}.0")[1], "k": 5})["hits"]] for i in range(10, 20)]
        m.stop()
        files = {}
        for d, _, names in os.walk(f"{vault}/.bastra"):
            for n in names:
                if n.endswith(".db"):
                    import sqlite3
                    c = sqlite3.connect(f"{d}/{n}"); data = repr(c.execute("SELECT id, hash, vector FROM vectors ORDER BY id").fetchall()).encode() if "vectors" in n else b""; c.close()
                else: data = open(f"{d}/{n}", "rb").read()
                files[os.path.relpath(f"{d}/{n}", vault)] = hashlib.sha256(re.sub(rb"20\d\d-\d\d-\d\dT[\d:.]+Z", b"T", data)).hexdigest()
        own = sorted(n for n in os.listdir(f"{m.home}/.bastra") if "vector" in n)
        return store, hits, {k: v for k, v in files.items() if "embed" in k or "vector" in k}, sorted(files), own, m.count()
    with cf.ThreadPoolExecutor(4) as pool:
        jobs = {(k, db): pool.submit(run, k, repo, db) for db in (None, "1") for k, repo in (("old", BASE), ("new", REPO))}
    for db, title in ((None, "without the variables"), ("1", "with BASTRA_VECTOR_DB=1")):
        old, new = jobs["old", db].result(), jobs["new", db].result()
        for what, x, y in zip(("health", "hits", "files", "all files", "local files", "embedded"), old, new):
            if x != y: print("differs:", title, what, x, y)
        check(f"{title}: files, contents, answers and /health as before", old == new and len(new[2]) >= 1 and not new[4], ", ".join(new[2]))

def s_scale():
    n = "100000"
    vault = mkdir(f"{WORK}/share/scale"); jsonv = mkdir(f"{WORK}/plain/scale-json")
    for d in (vault, jsonv): note(d, 0)
    def run(role, v, share):
        env = {"PATH": "/usr/bin", "HOME": mkdir(f"{WORK}/home/scale-{role}"), **({"BASTRA_VECTOR_SHARE": "1"} if share else {})}
        r = sh("node", f"{HERE}/scale.mjs", REPO, v, n, role, env=env, user=USER, group=USER, extra_groups=[])
        return json.loads(r.stdout.splitlines()[-1])
    with cf.ThreadPoolExecutor(2) as pool:
        j = pool.submit(run, "json", jsonv, False)
        a = run("a", f"{WORK}/mnt/a/scale", True)
        b = run("b", f"{WORK}/mnt/b/scale", True)
        again = run("b", f"{WORK}/mnt/b/scale", True)
        j = j.result()
    size = sum(map(os.path.getsize, journals(vault))) / 1e6
    db = sum(os.path.getsize(f"{d}/{f}") for d, _, fs in os.walk(f"{WORK}/home/scale-b/.bastra/vectors") for f in fs) / 1e6
    fmt = lambda r: f"{r['total_s']} s, {r['peak_mb']} MB, longest block {r['longest_block_ms']} ms with {r['block_cpu_ms']} ms of processor"
    check("100,000 vectors: written by A to database and journal", a["texts"] == 100000 and a["rows"] == 100000 and not a["error"] and not a["share"]["last_error"] and size > 500, f"{fmt(a)}; journal {size:.0f} MB")
    check("100,000 vectors: B reads the journal, embeds two to check it, same bytes", b["texts"] == 2 and b["rows"] == 100000 and b["same"], f"B embedded {b['texts']}; {fmt(b)}; database {db:.0f} MB")
    check("100,000 vectors: B starts again from its database", again["texts"] == 0 and again["same"], fmt(again))
    left = os.path.exists(f"{jsonv}/.bastra/embeddings.json")
    check("100,000 vectors: embeddings.json fails", not left and bool(j["error"]), str(j["error"]))

def clean():
    for s in Smb.all: s.kill()
    for p in procs:
        if p.poll() is None:
            try: os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError: pass
    for at in reversed(mounts): sh("umount", "-l", at, ok=False)
    left = [l for l in open("/proc/mounts") if WORK in l]
    for l in left: sh("umount", "-l", l.split()[1], ok=False)
    return left

if __name__ == "__main__":
    if any(WORK in l for l in open("/proc/mounts")): sys.exit("mounts of an earlier run are still there")
    if os.path.isdir(WORK): shutil.rmtree(WORK)
    for d in ("", "/share", "/mnt", "/home", "/plain"): mkdir(WORK + d)
    signal.signal(signal.SIGTERM, lambda *a: (clean(), os._exit(1)))
    sections = {k[2:]: v for k, v in globals().items() if k.startswith("s_")}
    chosen = sys.argv[1:] or list(sections)
    try:
        Smb("first", SMB_PORT, f"{WORK}/share")
        mount("a", SMB_PORT); mount("b", SMB_PORT, ",actimeo=2"); mount("c", SMB_PORT)
        def guarded(name):
            try: sections[name]()
            except Exception as e:
                traceback.print_exc(); check(f"section {name}", False, str(e)[:300])
        with cf.ThreadPoolExecutor(len(chosen)) as pool: list(pool.map(guarded, chosen))
    finally:
        clean()
    time.sleep(0.5)
    rest = [l.split()[1] for l in open("/proc/mounts") if WORK in l]
    alive = sh("pgrep", "-f", WORK, ok=False).stdout.split()
    alive = [p for p in alive if int(p) not in (os.getpid(), os.getppid())]
    check("mounts, smbd and daemons of the proof are gone", not rest and not alive, f"{len(rest)} mounts, {len(alive)} processes")
    bad = [n for n, ok in results if not ok]
    if not bad: shutil.rmtree(WORK) # 1.5 GB; kept after a failure for the logs
    print(f"{len(results) - len(bad)} of {len(results)} ok, {time.time() - BEGAN:.0f} s")
    sys.exit(bool(bad))
