#!/usr/bin/env python3
"""Req 6d261893 / #4592: actual CLI whole-process peak RSS on synthetic graphs.

Linux only (ru_maxrss KiB, a fresh wrapper process per run). No input vault
accepted. Both JS bundles must be built from the same base source plus the
change. Sequential 640 MiB old-space, 16 MiB semispace; stop our own child at
sampled RSS >1050 MiB or 150s. This is NOT a real-vault/kernel-OOM test.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import pathlib
import resource
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("demand", ROOT / "scripts/bench-demand-read.py")
demand = importlib.util.module_from_spec(spec)
spec.loader.exec_module(demand)


def rss(pid):
    try:
        for line in pathlib.Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1])
    except FileNotFoundError:
        pass
    return 0


def child(argv):
    start = time.monotonic()
    exceeded = None
    with tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        p = subprocess.Popen(argv, stdout=stdout, stderr=stderr, start_new_session=True)
        try:
            while p.poll() is None:
                if rss(p.pid) > 1050 * 1024 or time.monotonic() - start > 150:
                    exceeded = "synthetic test guard cancelled own child"
                    p.terminate()
                    try:
                        p.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        p.kill()
                    break
                time.sleep(0.025)
        finally:
            if p.poll() is None:
                p.kill()
            p.wait()
        usage = resource.getrusage(resource.RUSAGE_CHILDREN)
        stdout.seek(0)
        stderr.seek(0)
        print(json.dumps({"rc": p.returncode, "rssKiB": usage.ru_maxrss,
                          "wallMs": round((time.monotonic() - start) * 1000, 2),
                          "stdout": stdout.read().decode(), "stderr": stderr.read().decode(),
                          "cancelled": exceeded}))


def run(bundle, root, vault, argv):
    env = {"PATH": os.environ["PATH"], "HOME": str(root / "home"),
           "XDG_CACHE_HOME": str(root / "home/cache")}
    cmd = [sys.executable, __file__, "--child", "node", "--max-old-space-size=640",
           "--max-semi-space-size=16", str(bundle), *argv, "--vault", str(vault)]
    process = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=155, check=True)
    result = json.loads(process.stdout)
    if result["rc"] or result["cancelled"]:
        raise RuntimeError(f"CLI failure rc={result['rc']} {result['cancelled']}: {result['stderr'][-1000:]}")
    doc = json.loads(result["stdout"])
    assert doc["success"], doc
    return {"rssKiB": result["rssKiB"], "wallMs": result["wallMs"], "answer": doc}


def stable(doc):
    if isinstance(doc, dict):
        return {k: stable(v) for k, v in doc.items() if k not in
                ("durationMs", "loadDurationMs", "execDurationMs", "timestamp", "executionTimeMs")}
    if isinstance(doc, list):
        return [stable(v) for v in doc]
    return doc


def cachekey(path):
    doc = json.loads(path.read_text())
    doc["metadata"].pop("timestamp", None)
    digest = hashlib.sha256(json.dumps(doc, sort_keys=True, ensure_ascii=False,
                                      separators=(",", ":")).encode()).hexdigest()
    return digest, doc["metadata"]["tripleCount"], len(doc["inferred"])


def build(vault, notes):
    demand.build(vault, notes)
    proto = "4592a202-0000-4000-8000-000000000001"
    inst = "4592a202-0000-4000-8000-000000000002"
    directory = vault / "prototype-canary"
    directory.mkdir()
    file = directory / (proto + ".md")
    file.write_text(f'---\nexo__Asset_uid: "{proto}"\nexo__Instance_class: ["[[ems__Task]]"]\n'
                    'exo__Asset_label: "Synthetic prototype"\nperf__Owner: "OwnerA"\n---\n')
    (directory / (inst + ".md")).write_text(
        f'---\nexo__Asset_uid: "{inst}"\nexo__Instance_class: ["[[ems__Task]]"]\n'
        f'exo__Asset_label: "Synthetic inherited instance"\nexo__Asset_prototype: "[[{proto}]]"\n---\n')
    return file, inst


def paired(root, vault, bundle, args, cache, case, prepare, expected_inferred):
    rows = []
    for rep in range(3):
        order = [(bundle[0], "base"), (bundle[1], "candidate")]
        if rep % 2:
            order.reverse()
        values = {}
        for executable, mode in order:
            prepare()
            result = run(executable, root, vault, args)
            key = cachekey(cache)
            assert key[2] == expected_inferred, (case, key)
            values[mode] = {"cache": key, "answer": stable(result["answer"]),
                            "rss": result["rssKiB"], "wall": result["wallMs"]}
        base, cut = values["base"], values["candidate"]
        assert base["cache"] == cut["cache"], (case, "cache parity")
        assert base["answer"] == cut["answer"], (case, "response parity")
        row = {"case": case, "rep": rep, "exact": True,
               "fullRSSKiB": base["rss"], "candidateRSSKiB": cut["rss"],
               "fullMs": base["wall"], "candidateMs": cut["wall"], "cacheKey": base["cache"]}
        rows.append(row)
        print(json.dumps(row), flush=True)
    median = {k: statistics.median(x[k] for x in rows) for k in
              ("fullRSSKiB", "candidateRSSKiB", "fullMs", "candidateMs")}
    rss_ratio = median["candidateRSSKiB"] / median["fullRSSKiB"]
    wall_ratio = median["candidateMs"] / median["fullMs"]
    threshold = 0.85 if case in ("index", "stale-prototype") else 1.10
    good = rss_ratio <= threshold and wall_ratio <= 1.10
    print(json.dumps({"summary": case, "median": median, "rssRatio": rss_ratio,
                      "wallRatio": wall_ratio, "gate": good}), flush=True)
    return good


def main():
    if sys.platform != "linux":
        raise RuntimeError("Linux ru_maxrss in KiB required")
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=pathlib.Path, required=True)
    parser.add_argument("--candidate", type=pathlib.Path, required=True)
    parser.add_argument("--notes", type=int, choices=[4000, 10000], required=True)
    parser.add_argument("--fallback", action="store_true")
    a = parser.parse_args()
    bundle = (a.baseline.resolve(), a.candidate.resolve())
    passed = []
    with tempfile.TemporaryDirectory(prefix="exo4592-inference-bench-") as temp:
        root = pathlib.Path(temp)
        vault = root / "vault"
        vault.mkdir()
        (root / "home").mkdir()
        proto, inst = build(vault, a.notes)
        cache = vault / ".exocortex/cache/triples.json"
        backup = root / "original-cache.json"
        index = ["index", "--force", "--output", "json"]
        if not a.fallback:
            passed.append(paired(root, vault, bundle, index, cache, "index", lambda: None, 1))
            shutil.copyfile(cache, backup)
            source, stamp = proto.read_bytes(), proto.stat()

            def stale():
                proto.write_bytes(source.replace(b"OwnerA", b"OwnerB"))
                os.utime(proto, ns=(stamp.st_atime_ns, stamp.st_mtime_ns + 2000000000))
                shutil.copyfile(backup, cache)

            q = f'PREFIX perf: <https://exocortex.my/ontology/perf#> SELECT ?o WHERE {{ ?s exo:Asset_uid "{inst}"; perf:Owner ?o }}'
            args = ["query", q, "--read-only", "--use-cache", "--output", "json"]
            passed.append(paired(root, vault, bundle, args, cache, "stale-prototype", stale, 1))
        else:
            shutil.rmtree(proto.parent)
            passed.append(paired(root, vault, bundle, index, cache, "no-inferred-records", lambda: None, 0))
            # Every note is a self prototype endpoint but no self edge becomes
            # inherited. Dense projection takes the full legacy pipeline.
            for f in (vault / "synthetic").glob("*.md"):
                text = f.read_text()
                assert text.startswith("---\n")
                f.write_text(text.replace("\n---\n", f'\nexo__Asset_prototype: "[[{f.stem}]]"\n---\n', 1))
            passed.append(paired(root, vault, bundle, index, cache, "dense-self-prototype", lambda: None, 0))
    print(json.dumps({"allGates": all(passed), "notes": a.notes, "fallback": a.fallback}), flush=True)
    if not all(passed):
        raise SystemExit(2)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--child":
        child(sys.argv[2:])
    else:
        main()
