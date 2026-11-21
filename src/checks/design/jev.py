#!/usr/bin/env python3
"""Jev helpers for the design-review skill. Stdlib only.

Subcommands (all print JSON to stdout, log every Jev call to ~/.cache/design-review/jev-log.jsonl):

  triage-diff  --base REF [--repo DIR]
      One Jev call on the diff shape. Prints {tier: skip|light|full, structure, ...}.
      Without a key: tier is always "full".

  extract      --new PATH... [--repo DIR]
      Lists exported symbols in the new files with signature + first 15 lines, and
      string/regex literals worth an rg pass. No Jev. Scout writes behavior sentences from this.

  search       --queries FILE --root DIR... --exclude DIR... [--topk 15] [--threshold 0.7] [--repo DIR]
      queries FILE: JSON list of {id, symbol, file, start, end, sentence}.
      Runs a semantic search per sentence over roots minus excludes; also rg on literals from `extract`.
      Defaults to --engine ck: local embeddings, no API calls, top-k per sentence (--threshold ignored).
      The ck index lives in a source mirror under ~/.cache/design-review/ck, never in the repo.
      --engine jgrep / --engine jev scan every chunk through Jev; costly, kept for comparison.
      Writes full results {id: [hit...]} with hits {file,start,end,p,text,via} to --out (default: next to
      the queries file, Q.hits.json) and prints only a summary: per query the hit count and top three
      locations, plus _meta/_errors and literal hit locations. Hit text never reaches stdout; --full prints it.
      Missing ck (or key/jgrep for those engines) or engine failure: explicit degraded name/literal rg fallback.

  index        [--repo DIR]
      Builds or refreshes the ck index for a repo. Run once per repo outside any sandbox: large repos take
      a long time, and search refuses to build a missing index inline above DESIGN_REVIEW_CK_INLINE_MAX (400) files.
      Cache root is DESIGN_REVIEW_CACHE or ~/.cache/design-review (temp dir fallback if not writable).

  find         QUERY [--repo DIR] [--topk 10] [--lines 6] [--no-refresh]
      Ad-hoc semantic search over the repo's ck index: "where does this repo already do X".
      Refreshes changed files first (skip with --no-refresh); never builds a missing index for a large repo.
      Prints {hits: [{loc: file:start-end, score, preview}]}; verify with rg / ast-grep before relying on it.

  screen       --new-code FILE:START-END (--from SEARCH_OUT --id QID | --hits FILE) [--repo DIR]
      --from/--id: one query's hits from a search --out file. --hits FILE: JSON list of hits for one symbol. If >3 hits, one pick-best Choice narrows to 3.
      Then pair-screen on each, composite score, tier (drop|review|strong). Prints ranked list.
      Accepts ck, jgrep and native jev hits; --include-rg adds lexical hits.
      Without a key: passes up to three hits through with tier "review" for manual review.

  ask-files    --symbol NAME --signature FILE:START-END --files PATH... [--repo DIR]
      EXPERIMENTAL, not used by the persona. Whole-file state made Jev unreliable on cat.log
      (true sibling scored below threshold, unrelated files above). Kept for future tuning.

  ask          --set NAME --state FILE|-   [--repo DIR]
      Raw: send a state JSON with a named question set. For experiments.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


def cache_root() -> tuple[Path, str | None]:
    """DESIGN_REVIEW_CACHE or ~/.cache/design-review. Sandboxes (Codex workspace-write) can deny writes there
    even when the directory exists, so probe with a real write and fall back to the temp dir."""
    want = Path(os.environ.get("DESIGN_REVIEW_CACHE") or Path.home() / ".cache" / "design-review").expanduser()
    try:
        want.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=want):
            pass
        return want, None
    except OSError as e:
        tmp = Path(tempfile.gettempdir()) / "design-review"
        tmp.mkdir(parents=True, exist_ok=True)
        return tmp, f"{want} not writable ({e.strerror}); using {tmp}, so the ck index and log will not persist"


HERE = Path(__file__).resolve().parent
QUESTIONS_FILE = Path(os.environ.get("BB_JEV_QUESTIONS", str(HERE / "jev-questions.json")))
CACHE, CACHE_NOTE = cache_root()
LOG_FILE = CACHE / "jev-log.jsonl"
# Any System One server works (Jev, Clef, self-hosted Laya): TYPESAFE_BASE_URL is the host, the path is appended.
API = os.environ.get("TYPESAFE_BASE_URL", "https://api.typesafe.ai").rstrip("/") + "/v1/systemone"
MODEL = os.environ.get("TYPESAFE_MODEL", "jev-latest")
import shutil
RG = os.environ.get("DESIGN_REVIEW_RG") or shutil.which("rg") or ""
CK = os.environ.get("DESIGN_REVIEW_CK") or shutil.which("ck") or ""
CK_MODEL = os.environ.get("DESIGN_REVIEW_CK_MODEL", "jina-code")
CK_CACHE = CACHE / "ck"
# Above this many source files, a missing index is not built inside a review: it takes minutes to hours.
CK_INLINE_MAX = int(os.environ.get("DESIGN_REVIEW_CK_INLINE_MAX", "400"))

EXPORT_RE = re.compile(
    r"^export\s+(?:default\s+)?(?:async\s+)?(function\*?|const|let|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)"
)
TAILWIND_RE = re.compile(r"^[a-z0-9:\-\[\]/.%!()]+(\s+[a-z0-9:\-\[\]/.%!()]+)+$")
PY_DEF_RE = re.compile(r"^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)")
GO_FUNC_RE = re.compile(r"^func\s+(?:\(([^)]*)\)\s*)?([A-Za-z_]\w*)")
GO_TYPE_RE = re.compile(r"^type\s+([A-Za-z_]\w*)")
EXTRACT_SUFFIXES = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go")
LITERAL_RE = re.compile(r"""(["'`])((?:(?!\1)[^\\\n]|\\.){12,}?)\1""")


# ---------- key + API ----------

def resolve_key() -> str | None:
    key = os.environ.get("TYPESAFE_API_KEY") or os.environ.get("JEV_API_KEY")
    if key:
        return key.strip()
    env_file = Path.home() / ".config" / "jgrep" / "env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if line.startswith("TYPESAFE_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"')
    try:
        out = subprocess.run(["fish", "-c", "echo $TYPESAFE_API_KEY"], capture_output=True, text=True, timeout=5)
        val = out.stdout.strip().splitlines()[-1].strip() if out.stdout.strip() else ""
        if val.startswith("apikey_") or len(val) > 20:
            return val
    except Exception:
        pass
    return None


def load_questions() -> dict:
    return json.loads(QUESTIONS_FILE.read_text())


def question_set(name: str) -> dict:
    q = load_questions()
    if name not in q:
        sys.exit(f"unknown question set: {name}")
    return {k: v for k, v in q[name].items() if not k.startswith("_")}


def jev(key: str, state, questions: dict, set_name: str, retries: int = 3) -> dict:
    body = json.dumps({"state": state, "model": MODEL, "questions": questions}).encode()
    req = urllib.request.Request(
        API, data=body, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    )
    last = None
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                resp = json.load(r)
            answers = resp.get("answers", {})
            if set_name == "native-search":
                log({"set": set_name, "state_sha": sha(body), "questions": len(questions), "hits_ge_0.7": sum(1 for a in answers.values() if float(a.get("noul", 0)) >= 0.7), "model": resp.get("model")})
            else:
                log({"set": set_name, "state_sha": sha(body), "answers": answers, "model": resp.get("model")})
            return answers
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code}: {e.read()[:200]!r}"
            if e.code in (429, 500, 502, 503) and attempt < retries - 1:
                time.sleep(1.5 * (attempt + 1))
                continue
            break
        except Exception as e:  # network
            last = repr(e)
            time.sleep(1.5 * (attempt + 1))
    log({"set": set_name, "error": last})
    raise RuntimeError(f"jev call failed: {last}")


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:16]


def log(rec: dict) -> None:
    """Telemetry only: a failed write must never fail the review."""
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), **rec}
    try:
        LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a") as f:
            f.write(json.dumps(rec) + "\n")
    except OSError:
        pass


def val(ans: dict, qid: str) -> float:
    a = ans.get(qid) or {}
    for k in ("noul", "score"):
        if k in a:
            return float(a[k])
    return 0.0


# ---------- helpers ----------

def run(cmd: list[str], cwd: Path | None = None, env: dict | None = None) -> str:
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)
    if p.returncode not in (0, 1):
        raise RuntimeError(f"{cmd[0]} exited {p.returncode}: {p.stderr.strip()[:200]}")
    return p.stdout


def inside(repo: Path, p: Path) -> Path | None:
    """`p` resolved (symlinks followed), or None when it leaves `repo`. Paths here can come from the model or the PR."""
    try:
        r = (repo / p).resolve()
        r.relative_to(repo.resolve())
        return r
    except (ValueError, OSError):
        return None


def read_range(repo: Path, spec: str) -> str:
    """FILE:START-END -> text."""
    m = re.match(r"^(.+?):(\d+)-(\d+)$", spec)
    if not m:
        sys.exit(f"bad range spec: {spec} (want FILE:START-END)")
    path, a, b = m.group(1), int(m.group(2)), int(m.group(3))
    f = inside(repo, Path(path))
    if f is None or not f.is_file():
        sys.exit(f"not a file inside the repository: {path}")
    lines = f.read_text(errors="replace").splitlines()
    return "\n".join(lines[a - 1 : b])


def parse_jgrep_json(raw: str) -> list[dict]:
    i = raw.find("[")
    j = raw.rfind("]")
    if i < 0 or j < 0:
        raise ValueError("jgrep returned no JSON array")
    hits = json.loads(raw[i : j + 1], strict=False)
    if not isinstance(hits, list) or any(not isinstance(h, dict) or not {"file", "start", "end"} <= h.keys() for h in hits):
        raise ValueError("jgrep returned invalid hit records")
    return hits


def is_excluded(path: str, excludes: list[str]) -> bool:
    p = os.path.normpath(path)
    return any(p == os.path.normpath(e) or p.startswith(os.path.normpath(e) + "/") for e in excludes)


# ---------- triage-diff ----------

def cmd_triage_diff(a) -> dict:
    repo = Path(a.repo).resolve()
    stat = run(["git", "diff", "--stat", f"{a.base}...HEAD"], cwd=repo)
    diff = run(["git", "diff", "-U0", f"{a.base}...HEAD"], cwd=repo)
    hunks, added_exports, cur = [], [], ""
    for line in diff.splitlines():
        if line.startswith("+++ "):
            cur = line[6:] if line.startswith("+++ b/") else line[4:]
        elif line.startswith("@@"):
            hunks.append(f"{cur} {line}")
        elif line.startswith("+") and not line.startswith("+++"):
            body = line[1:]
            if EXPORT_RE.match(body) or PY_DEF_RE.match(body):
                added_exports.append(f"{cur}: {body.strip()[:120]}")
    state = {"stat": stat[-4000:], "hunks": hunks[:200], "added_exports": added_exports[:100]}
    key = resolve_key()
    tiers = load_questions()["_tiers"]
    if not key:
        return {"tier": "full", "reason": "no TYPESAFE_API_KEY", "added_exports": len(added_exports), "hunks": len(hunks)}
    if not hunks:
        return {"tier": "skip", "reason": "empty diff"}
    try:
        ans = jev(key, state, question_set("diff-triage"), "diff-triage")
    except RuntimeError as e:
        return {"tier": "full", "reason": f"jev unavailable: {e}", "added_exports": len(added_exports), "hunks": len(hunks)}
    st = ans.get("structure") or {}
    if not isinstance(st.get("score"), (int, float)) or not 0 <= float(st["score"]) <= 2:
        # a reply without a usable structure score must not skip review
        return {"tier": "full", "reason": "jev returned no structure score", "added_exports": len(added_exports), "hunks": len(hunks)}
    s = float(st["score"])
    tier = "skip" if s < tiers["light_max"] else "light" if s < tiers["full_min"] else "full"
    if val(ans, "new_abstraction") >= 0.6 and tier != "full":
        tier = "full"
    return {
        "tier": tier,
        "structure": round(s, 2),
        "new_abstraction": round(val(ans, "new_abstraction"), 2),
        "touches_shared": round(val(ans, "touches_shared"), 2),
        "added_exports": len(added_exports),
        "hunks": len(hunks),
    }


# ---------- extract ----------

def keep_literal(s: str) -> bool:
    """User-facing messages, media queries, and namespaced keys. Nothing else."""
    if "${" in s or s.startswith(("#/", "./", "../", "http", "/", "@", "M")) or re.search(r"[={}<>]", s):
        return False
    if s.startswith("(") and ":" in s:                       # media query
        return True
    if " " in s and re.search(r"[A-Z]", s) and len(s) >= 16 and not TAILWIND_RE.match(s):
        return True                                          # message
    if " " not in s and re.search(r"[:_.]", s) and re.search(r"[A-Za-z]{4}", s) and not re.search(r"[()\[\]/%]", s):
        return True                                          # key like room:join or STORAGE.key
    return False


def symbol_ends(f: Path, lines: list[str]) -> dict[int, int]:
    """Start line -> end line for top-level definitions. Python uses the AST; other files end a symbol at the
    line before the next column-0 statement (formatter-shaped code), trailing blank lines trimmed."""
    if f.suffix == ".py":
        import ast
        try:
            tree = ast.parse("\n".join(lines))
        except SyntaxError:
            tree = None
        if tree is not None:
            return {n.lineno: n.end_lineno for n in tree.body if getattr(n, "end_lineno", None)}
    ends: dict[int, int] = {}
    starts = [i for i, l in enumerate(lines, 1) if l and not l[0].isspace() and not l.startswith(("}", ")", "]", "*/"))]
    for k, s in enumerate(starts):
        e = (starts[k + 1] - 1) if k + 1 < len(starts) else len(lines)
        while e > s and not lines[e - 1].strip():
            e -= 1
        ends[s] = e
    return ends


def cmd_extract(a) -> dict:
    repo = Path(a.repo).resolve()
    files: list[Path] = []
    for p in a.new:
        pp = inside(repo, Path(p))
        if pp is None:
            continue
        if pp.is_dir():
            files += [r for f in pp.rglob("*") if f.suffix in EXTRACT_SUFFIXES and "node_modules" not in f.parts and (r := inside(repo, f)) and r.is_file()]
        elif pp.is_file():
            files.append(pp)
    files = list(dict.fromkeys(files))
    symbols, literals = [], {}
    for f in sorted(files):
        rel = str(f.relative_to(repo))
        if re.search(r"\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|/)tests?/", rel):
            continue
        lines = f.read_text(errors="replace").splitlines()
        ends = symbol_ends(f, lines)
        for i, line in enumerate(lines, 1):
            m = EXPORT_RE.match(line)
            kind, name = (m.group(1), m.group(2)) if m else (None, None)
            if not m and f.suffix == ".py":
                m = PY_DEF_RE.match(line)
                kind, name = ("def", m.group(1)) if m else (None, None)
            if not m and f.suffix == ".go":
                m = GO_TYPE_RE.match(line)
                if m:
                    kind, name = "type", m.group(1)
                else:
                    m = GO_FUNC_RE.match(line)
                    if m:
                        kind, name = "func", m.group(2)
                        recv = re.sub(r"\[.*\]|\*", "", (m.group(1) or "").split()[-1]) if (m.group(1) or "").split() else ""
                        if recv:  # method: qualify by receiver type so ids stay unique
                            name = f"{recv}.{name}"
            if m:
                end = ends.get(i, i)  # full extent, so self-hit filtering covers the whole symbol
                symbols.append({
                    "id": f"{rel}:{name}",
                    "symbol": name,
                    "kind": "type" if kind in ("type", "interface", "enum") else "value",
                    "file": rel,
                    "start": i,
                    "end": end,
                    "head": "\n".join(lines[i - 1 : min(end, i + 14)]),
                })
        text = "\n".join(lines)
        for m in LITERAL_RE.finditer(text):
            s = m.group(2)
            if keep_literal(s):
                literals.setdefault(s, rel)
    return {"symbols": symbols, "literals": [{"literal": k, "from": v} for k, v in literals.items()][:80]}


# ---------- search (native batched) ----------

CHUNK_MAX_LINES = 45
CHUNK_MIN_LINES = 4
CHUNK_MAX_CHARS = 1800
SOURCE_SUFFIXES = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs", ".css")
BOUNDARY_RE = re.compile(r"^(export\s|function\s|const\s|class\s|def\s|async\s|type\s|interface\s|@|fn\s|func\s|impl\s|\.[\w-]+\s*\{|[a-zA-Z_][\w-]*\s*\{$)")


def is_source(rel: str) -> bool:
    if not rel.endswith(SOURCE_SUFFIXES) or any(part in ("node_modules", "dist", "build", ".git") for part in Path(rel).parts):
        return False
    return not re.search(r"\.(test|spec)\.[jt]sx?$|_test\.(py|go)$|(^|/)test_[^/]*\.py$|(^|/)(__tests__|tests?)/|\.d\.ts$|\.gen\.[jt]sx?$", rel)


INDEX_MAX_BYTES = 256_000
GENERATED_RE = re.compile(r"@generated|auto-?generated|do not edit|generated by", re.I)


def indexable(path: Path) -> bool:
    """Generated and oversized files hold no reusable design and can stall ck for many minutes (a 1.9MB api-types.ts did)."""
    try:
        if path.stat().st_size > INDEX_MAX_BYTES:
            return False
        with path.open("rb") as f:
            head = f.read(2048).decode("utf-8", "replace")
    except OSError:
        return False
    return not GENERATED_RE.search(head)


def iter_source_files(repo: Path, roots: list[str], excludes: list[str]):
    """Regular source files under `roots`, minus excludes; symlinks are followed only when they stay inside `repo`."""
    repo = repo.resolve()
    seen: set[Path] = set()
    for r in roots:
        base = inside(repo, Path(r))
        if base is None:
            continue
        for f in [base] if base.is_file() else base.rglob("*"):
            real = inside(repo, f)
            if real is None or real in seen or not real.is_file():
                continue
            rel = str(f.relative_to(repo)) if f.is_relative_to(repo) else str(real.relative_to(repo))
            if is_source(rel) and not is_excluded(rel, excludes):
                seen.add(real)
                yield real


def chunk_file(repo: Path, f: Path) -> list[dict]:
    rel = str(f.relative_to(repo.resolve()))
    try:
        lines = f.read_text(errors="replace").splitlines()
    except Exception:
        return []
    chunks, start = [], 0
    i = 0
    while i < len(lines):
        length = i - start
        at_boundary = BOUNDARY_RE.match(lines[i]) and length >= CHUNK_MIN_LINES and (i == 0 or not lines[i - 1].strip() or length >= CHUNK_MAX_LINES // 2)
        if (at_boundary or length >= CHUNK_MAX_LINES) and length >= CHUNK_MIN_LINES:
            text = "\n".join(lines[start:i])
            if text.strip():
                chunks.append({"file": rel, "start": start + 1, "end": i, "text": text[:CHUNK_MAX_CHARS]})
            start = i
        i += 1
    if len(lines) - start >= 1:
        text = "\n".join(lines[start:])
        if text.strip():
            chunks.append({"file": rel, "start": start + 1, "end": len(lines), "text": text[:CHUNK_MAX_CHARS]})
    return chunks


def native_search(queries: list[dict], roots: list[str], excludes: list[str], repo: Path, key: str, threshold: float, max_questions: int = 96, workers: int = 8) -> tuple[dict, dict]:
    """All sentences against all chunks. One request per chunk batch carries every sentence as a noul."""
    chunks = [c for f in iter_source_files(repo, roots, excludes) for c in chunk_file(repo, f)]
    sents = [(q["id"], q["sentence"]) for q in queries]
    if not chunks or not sents:
        return {q["id"]: [] for q in queries}, {"chunks": len(chunks), "calls": 0, "errors": []}
    # questions per request = chunks × sentences ≤ max_questions: split along both axes
    sent_groups = [list(enumerate(sents))[i : i + max_questions] for i in range(0, len(sents), max_questions)]
    batches = []
    for group in sent_groups:
        per_call = max(1, min(8, max_questions // len(group)))
        batches += [(chunks[i : i + per_call], group) for i in range(0, len(chunks), per_call)]
    out: dict[str, list] = {q["id"]: [] for q in queries}
    errors: list[str] = []

    def one(job):
        batch, group = job
        state = {f"c{i}": c["text"] for i, c in enumerate(batch)}
        qs = {}
        for i in range(len(batch)):
            for si, (_, sent) in group:
                qs[f"c{i}_s{si}"] = {"type": "noul", "instructions": f"The code in c{i} {sent[0].lower() + sent[1:]}"}
        try:
            ans = jev(key, state, qs, "native-search")
        except Exception as e:
            errors.append(str(e)[:120]); return []
        hits = []
        for i, c in enumerate(batch):
            for si, (qid, _) in group:
                p = val(ans, f"c{i}_s{si}")
                if p >= threshold:
                    hits.append((qid, {**c, "p": round(p, 2), "via": "jev"}))
        return hits

    with cf.ThreadPoolExecutor(max_workers=workers) as ex:
        for hits in ex.map(one, batches):
            for qid, h in hits:
                out[qid].append(h)
    for qid, q in ((q["id"], q) for q in queries):
        out[qid] = [h for h in out[qid] if not (q.get("file") and h["file"] == q["file"] and not (h["end"] < q.get("start", 0) or h["start"] > q.get("end", 10**9)))]
        out[qid].sort(key=lambda h: -h["p"])
    return out, {"chunks": len(chunks), "calls": len(batches), "errors": errors}


# ---------- search (jgrep) ----------

SEARCH_ERRORS: list[str] = []


def jgrep_search(sentence: str, roots: list[str], repo: Path, key: str, threshold: float) -> list[dict]:
    """`roots`: the files to scan (already filtered by excludes), so excluded source never reaches Jev."""
    if not roots:
        return []  # jgrep would scan the whole working directory
    """Sequential, rate-limited. jgrep exits 2 on partial failure and still prints hits; retry once then keep what came back."""
    env = {**os.environ, "TYPESAFE_API_KEY": key}
    cmd = ["jgrep", "--json", "-t", str(threshold), "--concurrency", "4", "--rate", "6", "--retries", "6", "--", sentence, *roots]
    for attempt in range(2):
        try:
            p = subprocess.run(cmd, cwd=repo, env=env, capture_output=True, text=True, timeout=180)
        except (OSError, subprocess.TimeoutExpired) as e:
            SEARCH_ERRORS.append(f"{sentence[:50]}: {e}")
            return []
        try:
            hits = parse_jgrep_json(p.stdout)
        except ValueError as e:
            SEARCH_ERRORS.append(f"{sentence[:50]}: {e}")
            return []
        if p.returncode in (0, 1):
            return hits
        err = (p.stderr.strip().splitlines() or ["?"])[-1][:160]
        if attempt == 0:
            time.sleep(2)
            continue
        SEARCH_ERRORS.append(f"{sentence[:50]}: exit {p.returncode}: {err}")
        return hits
    return []


# ---------- search (ck, local embeddings) ----------

def ck_mirror(repo: Path, build: bool = False) -> Path:
    """ck writes its .ck/ index into the tree it searches. Search a source mirror under ~/.cache instead,
    so the reviewed repo stays untouched. Paths inside the mirror match repo-relative paths.
    Without build=True, a missing index for a large repo is an error rather than a long inline build."""
    listed = run(["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=repo).split("\0")
    want = {rel for rel in listed if rel and is_source(rel) and (f := inside(repo, Path(rel))) and f.is_file() and indexable(f)}
    mirror = CK_CACHE / sha(str(repo).encode())
    if not build and not (mirror / ".ck").exists() and len(want) > CK_INLINE_MAX:
        raise RuntimeError(
            f"no ck index yet for this repo ({len(want)} source files); build it once outside any sandbox: "
            f"python3 {Path(__file__).resolve()} index --repo {repo}"
        )
    mirror.mkdir(parents=True, exist_ok=True)
    changed = False
    for f in mirror.rglob("*"):
        rel = str(f.relative_to(mirror))
        if f.is_file() and not rel.startswith(".ck") and rel not in want:
            f.unlink()
            changed = True
    for rel in want:
        src, dst = repo / rel, mirror / rel
        st = src.stat()
        if not dst.exists() or dst.stat().st_mtime != st.st_mtime or dst.stat().st_size != st.st_size:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
            changed = True
    if build or changed or not (mirror / ".ck").exists():
        # Index once up front, so per-query searches never re-embed inside their own timeout. First run downloads the
        # embedding model (network once) and embeds the whole mirror; later runs only re-embed changed files.
        p = subprocess.run([CK, "--index", "--model", CK_MODEL, "-q", "."], cwd=mirror, capture_output=True, text=True, timeout=None if build else 1800)
        if p.returncode != 0:
            raise RuntimeError(f"ck --index failed: {p.stderr.strip()[-200:]}")
    return mirror


def ck_search(sentence: str, mirror: Path, topk: int) -> list[dict]:
    """Top-k only. ck scores are cosine similarities, not calibrated probabilities, so no threshold."""
    cmd = [CK, "--sem", "--jsonl", "--scores", "--full-section", "-q", "--threshold", "0", "--topk", str(topk), sentence, "."]
    try:
        p = subprocess.run(cmd, cwd=mirror, capture_output=True, text=True, timeout=180)
    except (OSError, subprocess.TimeoutExpired) as e:
        SEARCH_ERRORS.append(f"{sentence[:50]}: {e}")
        return []
    if p.returncode not in (0, 1):
        SEARCH_ERRORS.append(f"{sentence[:50]}: ck exit {p.returncode}: {(p.stderr.strip().splitlines() or ['?'])[-1][:160]}")
        return []
    base = os.path.realpath(mirror)
    hits, seen = [], set()
    for line in p.stdout.splitlines():
        try:
            r = json.loads(line)
        except json.JSONDecodeError:
            continue
        if "path" not in r or "span" not in r:
            continue
        rel = os.path.relpath(os.path.realpath(r["path"]), base)
        if not (mirror / rel).is_file():
            continue  # index entry for a file the last branch switch removed
        h = {"file": rel, "start": r["span"]["line_start"], "end": r["span"]["line_end"], "p": round(float(r.get("score", 0)), 3), "text": r.get("snippet", "")}
        if (h["file"], h["start"], h["end"]) not in seen:
            seen.add((h["file"], h["start"], h["end"]))
            hits.append(h)
    return hits


BOILERPLATE_RE = re.compile(r"^(import\s|from\s\S+\s+import\s|export\s*\{|export\s*\*|\}\s*from\s|\"\"\"|\'\'\'|#|//|/\*|\*)")


def is_boilerplate(text: str) -> bool:
    """Import blocks, module docstrings and comment banners: ck ranks them near anything in the same module,
    and Jev scores them as related, but they carry no reusable behaviour."""
    body = [l.strip() for l in text.splitlines() if l.strip()]
    if not body:
        return True
    noise = sum(1 for l in body if BOILERPLATE_RE.match(l) or l in (")", "}", "};", "});", "]"))
    return noise / len(body) >= 0.6


def under_roots(path: str, roots: list[str]) -> bool:
    p = os.path.normpath(path)
    return any(os.path.normpath(r) == "." or p == os.path.normpath(r) or p.startswith(os.path.normpath(r) + "/") for r in roots)


# Lexical fallback greps symbol names. Generic names flood the judge with unrelated matches, so skip them and cap the rest.
GENERIC_NAMES = {"run", "main", "get", "set", "init", "handle", "handler", "update", "create", "load", "save", "start", "stop",
                 "reset", "parse", "render", "build", "process", "execute", "index", "default", "config", "props", "state",
                 "data", "value", "result", "options", "client", "service", "utils", "helper", "test"}
RG_SYMBOL_MAX = 25


def rg_literal(lit: str, roots: list[str], repo: Path, word: bool = False) -> list[dict]:
    if lit.startswith("/") and lit.endswith("/"):
        pat, fixed = lit[1:-1], False
    else:
        pat, fixed = lit, True
    w = ["-w"] if word else []
    if RG:
        cmd = [RG, "-n", "--with-filename", "--no-heading", "--color", "never"] + w + (["-F"] if fixed else []) + ["--", pat, *roots]
    else:
        cmd = ["grep", "-rnH", "--exclude-dir=node_modules", "-I"] + w + (["-F"] if fixed else ["-E"]) + ["--", pat, *roots]
    out = run(cmd, cwd=repo)
    hits = []
    for line in out.splitlines():
        m = re.match(r"^(.+?):(\d+):(.*)$", line)
        if m:
            hits.append({"file": m.group(1), "start": int(m.group(2)), "end": int(m.group(2)), "p": 1.0, "text": m.group(3).strip()[:200], "via": f"rg:{lit[:40]}"})
    return hits


def cmd_search(a) -> dict:
    """Full candidates go to a file; stdout stays small because it lands in the judge's context."""
    out = run_search(a)
    dest = Path(a.out) if a.out else Path(a.queries).with_suffix(".hits.json")
    dest.write_text(json.dumps(out))
    if a.full:
        return out
    summary = {"out": str(dest), "_meta": out.get("_meta", {})}
    if out.get("_errors"):
        summary["_errors"] = out["_errors"]
    summary["queries"] = {
        qid: {"hits": len(hits), "top": [f"{h['file']}:{h['start']}-{h['end']} p={h['p']} {h.get('via', '')}" for h in hits[:3]]}
        for qid, hits in out.items() if not qid.startswith("_")
    }
    if out.get("_literals"):
        summary["_literals"] = [f"{h['file']}:{h['start']} {h['via']} (from {h['new_file']})" for h in out["_literals"][:30]]
    return summary


def run_search(a) -> dict:
    repo = Path(a.repo).resolve()
    queries = json.loads(Path(a.queries).read_text())
    key = resolve_key()
    # roots and excludes are compared with repo-relative hit paths: absolute ones are made relative (and dropped when
    # they point outside the repo)
    def rel(p: str) -> str | None:
        r = inside(repo, Path(p))
        return None if r is None else (os.path.relpath(r, repo) or ".")
    roots = [x for x in (rel(r) for r in a.root) if x is not None] or ["."]
    # Keep siblings and other symbols in the same file available as prior art.
    excludes = list(dict.fromkeys(x for x in (rel(e) for e in (a.exclude or [])) if x is not None))
    out: dict[str, list] = {}
    SEARCH_ERRORS.clear()

    if key and a.engine == "jev":
        out, meta = native_search(queries, roots, excludes, repo, key, a.threshold)
        out["_meta"] = {**meta, "engine": "jev", "degraded": bool(meta["errors"])}
        if meta["errors"]:
            out["_errors"] = meta["errors"]
            # keep partial Jev hits and add the documented lexical fallback on symbol names
            for q in queries:
                name = q.get("symbol") or ""
                if len(name) < 4 or name.lower() in GENERIC_NAMES:
                    continue
                lex = [h for h in rg_literal(name, roots, repo, word=True) if not is_excluded(h["file"], excludes) and h["file"] != q.get("file")]
                out[q["id"]] = sorted(out.get(q["id"], []) + lex[:RG_SYMBOL_MAX], key=lambda h: -h["p"])
        if a.literals:
            lits = json.loads(Path(a.literals).read_text())
            lit_hits = []
            for item in lits:
                for h in rg_literal(item["literal"], roots, repo):
                    if not is_excluded(h["file"], excludes):
                        lit_hits.append({**h, "new_file": item["from"]})
            out["_literals"] = lit_hits[:60]
        return out

    engine, mirror = a.engine, None
    if engine == "ck":
        if not CK:
            SEARCH_ERRORS.append("ck not found (cargo install ck-search): name/literal rg fallback only")
        else:
            try:
                mirror = ck_mirror(repo)
            except (RuntimeError, OSError, subprocess.TimeoutExpired) as e:
                SEARCH_ERRORS.append(f"ck index unavailable: {str(e)[:400]}; name/literal rg fallback only")
        semantic = mirror is not None
    else:
        if not key:
            SEARCH_ERRORS.append("No API key: name/literal rg fallback only; semantic coverage unavailable")
        elif not shutil.which("jgrep"):
            SEARCH_ERRORS.append("jgrep not found: name/literal rg fallback only")
        semantic = bool(key and shutil.which("jgrep"))

    rg_skipped, rg_truncated = [], {}
    # jgrep reads whatever it is given: hand it only allowed, contained source files
    repo_r = repo.resolve()
    jgrep_files = [str(f.relative_to(repo_r)) for f in iter_source_files(repo, roots, excludes)] if semantic and engine != "ck" else []

    def one(q):
        hits = []
        before = len(SEARCH_ERRORS)
        if semantic:
            found = ck_search(q["sentence"], mirror, a.topk) if engine == "ck" else jgrep_search(q["sentence"], jgrep_files, repo, key, a.threshold)
            for h in found:
                if is_excluded(h["file"], excludes) or not under_roots(h["file"], roots) or is_boilerplate(h.get("text", "")):
                    continue
                if q.get("file") and h["file"] == q["file"] and not (h["end"] < q.get("start", 0) or h["start"] > q.get("end", 10**9)):
                    continue  # self-hit
                hits.append({**h, "text": h.get("text", "")[:1200], "via": "ck" if engine == "ck" else "jgrep"})
        if not semantic or len(SEARCH_ERRORS) > before:
            # Keep partial semantic hits and supplement with explicit lexical fallback.
            name = q.get("symbol") or ""
            if len(name) < 4 or name.lower() in GENERIC_NAMES:
                rg_skipped.append(q["id"])
            else:
                lex = [h for h in rg_literal(name, roots, repo, word=True) if not is_excluded(h["file"], excludes) and h["file"] != q.get("file")]
                if len(lex) > RG_SYMBOL_MAX:
                    rg_truncated[q["id"]] = len(lex)
                hits += lex[:RG_SYMBOL_MAX]
        return q["id"], hits

    for q in queries:  # sequential on purpose: ck shares one index; jgrep is rate-limited
        qid, hits = one(q)
        out[qid] = sorted(hits, key=lambda h: -h["p"])
    out["_meta"] = {"engine": (engine if engine == "ck" else "jgrep") if semantic else "rg", "degraded": bool(SEARCH_ERRORS)}
    if rg_skipped:
        out["_meta"]["rg_skipped_generic"] = rg_skipped
    if rg_truncated:
        out["_meta"]["rg_truncated"] = {k: f"{RG_SYMBOL_MAX} of {n}" for k, n in rg_truncated.items()}
    if CACHE_NOTE:
        out["_meta"]["cache"] = CACHE_NOTE
    if SEARCH_ERRORS:
        out["_errors"] = list(SEARCH_ERRORS)

    if a.literals:
        lits = json.loads(Path(a.literals).read_text())
        lit_hits = []
        for item in lits:
            for h in rg_literal(item["literal"], roots, repo):
                if not is_excluded(h["file"], excludes):
                    lit_hits.append({**h, "new_file": item["from"]})
        out["_literals"] = lit_hits[:60]
    return out


# ---------- screen ----------


PICK_MAX = 15


def load_hits(a) -> list[dict]:
    if a.hits:
        return json.loads(Path(a.hits).read_text())
    if not (a.from_ and a.id):
        sys.exit("screen needs --from SEARCH_OUT --id QID, or --hits FILE")
    results = json.loads(Path(a.from_).read_text())
    if a.id not in results:
        sys.exit(f"query id {a.id!r} not in {a.from_}")
    return results[a.id]


def screening_hits(hits: list[dict], include_rg: bool, key: str | None) -> list[dict]:
    return [h for h in hits if h.get("via", "jgrep") in ("ck", "jgrep", "jev") or include_rg or not key]

def composite(ans: dict, weights: dict) -> float:
    return round(
        weights["relation"] * (val(ans, "relation") / 2.0)
        + weights["extractable"] * val(ans, "extractable")
        + weights["shared_knowledge"] * val(ans, "shared_knowledge"),
        3,
    )


def cmd_screen(a) -> dict:
    try:
        return screen(a)
    except RuntimeError as e:
        hits = screening_hits(load_hits(a), a.include_rg, resolve_key())
        return {"new_code": a.new_code, "screened": False, "reason": f"jev unavailable: {e}", "ranked": [{**h, "tier": "review"} for h in hits[:3]]}


def screen(a) -> dict:
    repo = Path(a.repo).resolve()
    new_code = read_range(repo, a.new_code)
    hits = load_hits(a)
    key = resolve_key()
    hits = screening_hits(hits, a.include_rg, key)
    q = load_questions()
    weights, tiers = q["_weights"], q["_tiers"]
    if not key:
        return {"new_code": a.new_code, "screened": False, "reason": "No API key: candidates require manual review", "ranked": [{**h, "tier": "review"} for h in hits[:3]]}
    if not hits:
        return {"new_code": a.new_code, "screened": True, "ranked": []}

    picked = hits
    pick = None
    if len(hits) > 3:
        # ck ranks by similarity only, so let pick-best see the whole top-k shortlist; still one call.
        cands = {f"c{i}": h for i, h in enumerate(hits[:PICK_MAX])}
        qs = question_set("pick-best")
        qs["best"] = {**qs["best"], "criteria": {cid: f"{h['file']}:{h['start']}-{h['end']} " + h.get("text", "")[:80].replace("\n", " ") for cid, h in cands.items()}}
        ans = jev(key, {"new_code": new_code, "candidates": {cid: h.get("text", "")[:1200] for cid, h in cands.items()}}, qs, "pick-best")
        probs = (ans.get("best") or {}).get("probabilities") or {}
        order = sorted(cands, key=lambda c: -probs.get(c, 0)) if probs else list(cands)
        picked = [cands[c] for c in order[:3]]
        pick = {"any_match": round(val(ans, "any_match"), 2), "best": (ans.get("best") or {}).get("choice"), "probabilities": {c: round(p, 2) for c, p in probs.items()}}

    def screen_one(h):
        existing = h.get("text") or read_range(repo, f"{h['file']}:{h['start']}-{h['end']}")
        ans = jev(key, {"new_code": new_code, "existing_code": existing[:4000]}, question_set("pair-screen"), "pair-screen")
        c = composite(ans, weights)
        tier = "drop" if c < tiers["drop"] else "strong" if c >= tiers["strong"] else "review"
        kind = "knowledge" if val(ans, "shared_knowledge") >= 0.5 else "logic"
        return {
            "file": h["file"], "start": h["start"], "end": h["end"], "jgrep_p": h.get("p"),
            "relation": round(val(ans, "relation"), 2), "shared_knowledge": round(val(ans, "shared_knowledge"), 2),
            "extractable": round(val(ans, "extractable"), 2), "composite": c, "tier": tier, "kind": kind,
        }

    with cf.ThreadPoolExecutor(max_workers=4) as ex:
        ranked = list(ex.map(screen_one, picked[:3]))
    ranked.sort(key=lambda r: -r["composite"])
    # The judge reads every strong hit but only the best review per symbol; the rest stay visible as capped drops.
    seen_review = False
    for r in ranked:
        if r["tier"] == "review":
            if seen_review:
                r["tier"], r["capped"] = "drop", True
            seen_review = True
    return {"new_code": a.new_code, "screened": True, "pick": pick, "ranked": ranked}


# ---------- index ----------

def repo_root(path: str) -> Path:
    """The mirror is keyed by the repo path, so a subdirectory must resolve to the same root as the repo."""
    p = Path(path).resolve()
    try:
        return Path(run(["git", "rev-parse", "--show-toplevel"], cwd=p).strip()).resolve()
    except Exception:
        return p


def require_ck(cmd: str) -> None:
    if not CK:
        sys.exit(f"{cmd} needs ck (cargo install ck-search)")
    p = subprocess.run([CK, "--version"], capture_output=True, text=True)
    if p.returncode != 0:
        sys.exit(f"ck at {CK} does not run: {(p.stderr.strip().splitlines() or ['?'])[0][:200]}")


def cmd_index(a) -> dict:
    require_ck("index")
    repo, t0 = repo_root(a.repo), time.time()
    mirror = ck_mirror(repo, build=True)
    files = sum(1 for f in mirror.rglob("*") if f.is_file() and ".ck" not in f.relative_to(mirror).parts[:1])
    return {"repo": str(repo), "mirror": str(mirror), "model": CK_MODEL, "files": files, "seconds": round(time.time() - t0)}


# ---------- find (ad-hoc semantic search) ----------

def cmd_find(a) -> dict:
    require_ck("find")
    repo = repo_root(a.repo)
    mirror = CK_CACHE / sha(str(repo).encode())
    if a.no_refresh:
        if not (mirror / ".ck").exists():
            sys.exit(f"no ck index for {repo}; run: python3 {Path(__file__).resolve()} index --repo {repo}")
    else:
        try:
            mirror = ck_mirror(repo)
        except RuntimeError as e:
            sys.exit(str(e))
    hits = [h for h in ck_search(a.query, mirror, a.topk) if not is_boilerplate(h["text"])]
    out = []
    for h in hits:
        r = {"loc": f"{h['file']}:{h['start']}-{h['end']}", "score": h["p"]}
        if a.lines > 0:
            r["preview"] = "\n".join(h["text"].splitlines()[: a.lines])
        out.append(r)
    res = {"repo": str(repo), "query": a.query, "hits": out}
    if SEARCH_ERRORS:
        res["_errors"] = SEARCH_ERRORS
    return res


# ---------- ask-files ----------

def cmd_ask_files(a) -> dict:
    repo = Path(a.repo).resolve()
    key = resolve_key()
    if not key:
        sys.exit("ask-files needs TYPESAFE_API_KEY")
    signature = read_range(repo, a.signature)
    qs = question_set("file-triage")

    def one(path):
        p = inside(repo, Path(path))
        if p is None or not p.is_file():
            return path, {"error": "missing"}
        content = p.read_text(errors="replace")[:12000]
        ans = jev(key, {"symbol": a.symbol, "signature": signature, "file": content}, qs, "file-triage")
        r = {k: round(val(ans, k), 2) for k in qs}
        r["read"] = max(r.values()) >= a.threshold
        return path, r

    with cf.ThreadPoolExecutor(max_workers=8) as ex:
        results = dict(ex.map(one, a.files))
    return {"symbol": a.symbol, "threshold": a.threshold, "files": results, "read": [p for p, r in results.items() if r.get("read")]}


# ---------- ask ----------

def cmd_ask(a) -> dict:
    key = resolve_key()
    if not key:
        sys.exit("ask needs TYPESAFE_API_KEY")
    state = json.load(sys.stdin) if a.state == "-" else json.loads(Path(a.state).read_text())
    return jev(key, state, question_set(a.set), a.set)


# ---------- main ----------

def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("triage-diff"); p.add_argument("--base", default="main"); p.add_argument("--repo", default=".")
    p = sub.add_parser("extract"); p.add_argument("--new", nargs="+", required=True); p.add_argument("--repo", default=".")
    p = sub.add_parser("search"); p.add_argument("--queries", required=True); p.add_argument("--root", nargs="+", required=True)
    p.add_argument("--exclude", nargs="*", default=[]); p.add_argument("--threshold", type=float, default=0.7)
    p.add_argument("--literals", help="JSON list from extract.literals to rg for"); p.add_argument("--repo", default=".")
    p.add_argument("--engine", choices=["ck", "jgrep", "jev"], default="ck", help="ck: local embeddings, top-k per sentence (default). jgrep / jev: every chunk through Jev; costly.")
    p.add_argument("--topk", type=int, default=15, help="ck: candidates kept per sentence before screening")
    p.add_argument("--out", help="where to write full results (default: <queries>.hits.json)")
    p.add_argument("--full", action="store_true", help="print full results, hit text included, instead of the summary")
    p = sub.add_parser("index"); p.add_argument("--repo", default=".")
    p = sub.add_parser("find"); p.add_argument("query"); p.add_argument("--repo", default="."); p.add_argument("--topk", type=int, default=10)
    p.add_argument("--lines", type=int, default=6, help="preview lines per hit (0 for locations only)"); p.add_argument("--no-refresh", action="store_true")
    p = sub.add_parser("screen"); p.add_argument("--new-code", required=True); p.add_argument("--hits")
    p.add_argument("--from", dest="from_", help="search --out file"); p.add_argument("--id", help="query id within --from")
    p.add_argument("--include-rg", action="store_true"); p.add_argument("--repo", default=".")
    p = sub.add_parser("ask-files"); p.add_argument("--symbol", required=True); p.add_argument("--signature", required=True)
    p.add_argument("--files", nargs="+", required=True); p.add_argument("--threshold", type=float, default=0.5); p.add_argument("--repo", default=".")
    p = sub.add_parser("ask"); p.add_argument("--set", required=True); p.add_argument("--state", required=True); p.add_argument("--repo", default=".")

    a = ap.parse_args()
    fn = {"triage-diff": cmd_triage_diff, "extract": cmd_extract, "search": cmd_search, "index": cmd_index, "find": cmd_find, "screen": cmd_screen, "ask-files": cmd_ask_files, "ask": cmd_ask}[a.cmd]
    res = fn(a)
    if CACHE_NOTE and isinstance(res, dict) and a.cmd != "search":  # search reports it in _meta
        res["_cache"] = CACHE_NOTE
    print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
