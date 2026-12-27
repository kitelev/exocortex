#!/usr/bin/env python3
"""Bounded synthetic CLI benchmark for PERF-001 (#4592), no vault input.

Build/copy the baseline and candidate CLI bundles, then run:
  python3 scripts/bench-compact-triple-indexes.py --baseline /tmp/base-cli.cjs \
    --candidate packages/cli/dist/index.js --files 1200
One process at a time, 256 MiB old-space, 16 MiB semispace, at most 2000
synthetic notes, 90s per command. All local CLI state is disposable.
"""
import argparse
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess
import tempfile
import time


def uid(i):
    return f"b4592000-0000-4000-8000-{i:012x}"


def create_vault(vault, count):
    # Existing public test fixture adds a non-vacuous SHACL report. Copy only
    # its Markdown files, never a live vault, then create synthetic ABox notes.
    fixture = Path(__file__).resolve().parents[1] / "packages/cli/tests/fixtures/shacl-integration"
    for src in sorted(fixture.rglob("*.md")):
        if src.is_symlink():
            raise AssertionError("Unexpected symlink in test fixture")
        dest = vault / src.relative_to(fixture)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dest)
    data = vault / "synthetic"
    data.mkdir()
    for i in range(count):
        fields = [
            "---", f'exo__Asset_uid: "{uid(i)}"',
            f'exo__Asset_label: "synthetic asset {i}"',
            'exo__Instance_class: ["[[ems__Task]]"]',
            f'ems__Task_name: "synthetic task {i}"',
            "ems__Task_count: 1",
            f'exo__Asset_description: "synthetic description {i}"',
            'exo__Asset_createdAt: 2026-12-01T12:00:00',
            f'synthetic__status: "ready"',
            f'synthetic__group: "group {i % 8}"',
            f'synthetic__link: "[[{uid((i + 1) % count)}]]"',
            f'aliases: ["synthetic alias {i}"]',
            "---", "",
        ]
        (data / (uid(i) + ".md")).write_text("\n".join(fields), encoding="utf-8")


def run_cli(bundle, vault, home, args, expected_rc):
    mac = platform.system() == "Darwin"
    timed = ["/usr/bin/time", "-l" if mac else "-v"]
    env = dict(os.environ)
    env.update({"HOME": str(home), "XDG_CACHE_HOME": str(home / "cache")})
    env.pop("EXOCORTEX_SPARQL_SERVICE", None)
    env.pop("NODE_OPTIONS", None)
    cmd = timed + [
        "node", "--max-old-space-size=256", "--max-semi-space-size=16",
        str(bundle), *args, "--vault", str(vault),
    ]
    start = time.monotonic()
    process = subprocess.Popen(
        cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(timeout=90)
    except subprocess.TimeoutExpired as exc:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
        raise RuntimeError("Synthetic benchmark timeout (own process group stopped)") from exc
    if process.returncode != expected_rc:
        raise RuntimeError(f"Unexpected rc {process.returncode} for {args}: {stderr[-1500:]}")
    pattern = r"^\s*(\d+)\s+maximum resident set size" if mac else r"Maximum resident set size \(kbytes\):\s*(\d+)"
    rss = re.search(pattern, stderr, re.MULTILINE)
    if not rss:
        raise RuntimeError("No peak RSS from /usr/bin/time")
    answer = json.loads(stdout)
    if not answer.get("success"):
        raise AssertionError("CLI did not return a successful structured answer")
    metric = {
        "wallMs": round((time.monotonic() - start) * 1000, 2),
        "peakRSSBytes": int(rss[1]) * (1 if mac else 1024),
        "rc": process.returncode,
    }
    return answer, metric


def exercise(bundle, count, tag):
    with tempfile.TemporaryDirectory(prefix="exo-compact-index-bench-") as tmp:
        root = Path(tmp)
        vault = root / "vault"
        home = root / "home"
        vault.mkdir()
        home.mkdir()
        create_vault(vault, count)
        results = {}
        semantic = {}
        query = f'SELECT ?l WHERE {{ ?s exo:Asset_uid "{uid(0)}"; exo:Asset_label ?l }}'
        query_all = "SELECT (COUNT(?s) AS ?n) WHERE { ?s exo:Asset_label ?l }"
        answer, results["index"] = run_cli(bundle, vault, home, ["index", "--force", "--output", "json"], 0)
        semantic["index"] = {"tripleCount": answer["data"]["cache"]["tripleCount"], "validation": answer["data"]["validation"]}
        answer, results["queryFresh"] = run_cli(bundle, vault, home, ["query", query, "--use-cache", "--no-cache", "--output", "json"], 0)
        assert answer["meta"]["cacheHit"] is True and answer["data"]["count"] == 1
        assert "synthetic asset 0" in json.dumps(answer["data"]["bindings"])
        semantic["queryFresh"] = answer["data"]["bindings"]
        # Change a tracked synthetic note; cached query must observe the change.
        target = vault / "synthetic" / (uid(0) + ".md")
        old_mtime = target.stat().st_mtime
        target.write_text(target.read_text().replace('"synthetic asset 0"', '"updated synthetic asset 0"'))
        os.utime(target, (old_mtime + 1, old_mtime + 1))
        answer, results["queryStale"] = run_cli(bundle, vault, home, ["query", query, "--use-cache", "--no-cache", "--output", "json"], 0)
        assert answer["data"]["count"] == 1 and "updated synthetic asset 0" in json.dumps(answer["data"]["bindings"])
        semantic["queryStale"] = answer["data"]["bindings"]
        answer, results["queryFull"] = run_cli(bundle, vault, home, ["query", query_all, "--no-cache", "--output", "json"], 0)
        assert answer["meta"]["cacheHit"] is False
        semantic["queryFull"] = answer["data"]["bindings"]
        # The checked-in SHACL fixture intentionally contains known violations:
        # exit 1 is the expected validator verdict, not a failed process.
        for name, args in [
            ("validateCached", ["validate", "schema", "--shapes-mode", "--format", "json", "--use-cache"]),
            ("validateFull", ["validate", "schema", "--shapes-mode", "--format", "json"]),
        ]:
            answer, results[name] = run_cli(bundle, vault, home, args, 1)
            data = answer["data"]
            assert data["violationCount"] > 0 and data["conforms"] is False
            data.pop("vaultPath", None)
            semantic[name] = data
        assert semantic["validateCached"] == semantic["validateFull"]
        print(json.dumps({"bundle": tag, "syntheticFiles": count, "triples": semantic["index"].get("tripleCount"), "metrics": results}), flush=True)
        return semantic


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--candidate", type=Path)
    parser.add_argument("--files", type=int, default=300)
    args = parser.parse_args()
    if not 1 <= args.files <= 2000:
        parser.error("Synthetic file count must be 1..2000")
    baseline = exercise(args.baseline.resolve(), args.files, "baseline")
    if args.candidate:
        candidate = exercise(args.candidate.resolve(), args.files, "candidate")
        if baseline != candidate:
            raise AssertionError("Baseline/candidate CLI answers differ")
        print("Exact structured CLI answer/validation parity verified.", flush=True)


if __name__ == "__main__":
    main()
