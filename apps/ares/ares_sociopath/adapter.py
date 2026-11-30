"""Sociopath CLI JSON -> ares_evidence.Evidence (source=OSINT, metadata.source_family='sociopath').

CLI facts (from the project's README / profile.go): `sociopath --json <url>` prints a JSON array of profiles with Go
field names (Platform, URL, Username, UpdatedAt, Error, Authenticated, IsGuess, Confidence, GuessMatch, ...);
`--guess <username>` discovers related profiles (marked IsGuess=true with Confidence 0..1). This adapter whitelists
Platform/URL/UpdatedAt/IsGuess/Confidence/GuessMatch/Error/Authenticated and DROPS everything else (Name, Bio, Posts,
Content, avatars, ...): no personal text enters ARES. Never passes --browser.
"""
import asyncio
import hashlib
import json
import os
from datetime import datetime, timezone

from ares_evidence.contracts import Evidence, EvidenceSource, EvidenceType, Provenance
from ares_contracts.stages import Stage

ADAPTER_VERSION = "sociopath-adapter-1"
SOURCE_FAMILY = "sociopath"
ENABLED_ENV, BIN_ENV, TIMEOUT_ENV = "ARES_SOCIOPATH_ENABLED", "ARES_SOCIOPATH_BIN", "ARES_SOCIOPATH_TIMEOUT"
MAX_OUTPUT, MAX_PROFILES, MAX_REASON_LEN = 2_000_000, 50, 40
# rule-based constants (NOT probabilities)
CONFIRMED = {"confidence": 0.7, "directness": 0.7, "reliability": 0.7}
GUESS = {"directness": 0.3, "reliability": 0.3}
GUESS_CONF_CAP = 0.6          # a guess can never be as confident as a fetched profile
RECENT_DAYS, AGING_DAYS = 30, 180


def enabled() -> bool:
    return os.getenv(ENABLED_ENV, "false").strip().lower() in {"1", "true", "yes", "on"}


def binary_path() -> str | None:
    p = os.getenv(BIN_ENV, "").strip()
    return p if p and os.path.isfile(p) and os.access(p, os.X_OK) else None


def _freshness(updated_at, now: datetime) -> str:
    try:
        ts = datetime.fromisoformat(str(updated_at).replace("Z", "+00:00"))
        ts = ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
    except (ValueError, TypeError):
        return "UNKNOWN"
    age = (now - ts).days
    return "RECENT" if age <= RECENT_DAYS else "AGING" if age <= AGING_DAYS else "STALE"


def parse_output(text) -> list:
    """CLI stdout -> whitelisted profile dicts. Malformed / unexpected JSON -> []. Never raises."""
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        return []
    items = data if isinstance(data, list) else [data] if isinstance(data, dict) else []
    out = []
    for p in items[:MAX_PROFILES]:
        if not isinstance(p, dict):
            continue
        platform, url = p.get("Platform"), p.get("URL")
        if not (isinstance(platform, str) and platform.strip() and isinstance(url, str) and url.strip()):
            continue
        if p.get("Error") or p.get("Authenticated"):
            continue                                  # failed fetch, or authenticated data we never asked for
        conf = p.get("Confidence")
        conf = float(conf) if isinstance(conf, (int, float)) and not isinstance(conf, bool) and 0 <= conf <= 1 else None
        reasons = [str(r)[:MAX_REASON_LEN] for r in (p.get("GuessMatch") or []) if isinstance(r, str)][:5]
        out.append({"platform": platform.strip().lower()[:32], "url": url.strip()[:300],
                    "is_guess": bool(p.get("IsGuess")), "confidence": conf,
                    "updated_at": p.get("UpdatedAt") if isinstance(p.get("UpdatedAt"), str) else None,
                    "match_reasons": reasons})
    return out


def to_evidence(profiles, chat_id: int, message_id=None, now: datetime | None = None) -> list:
    now = now if isinstance(now, datetime) and now.tzinfo else datetime.now(timezone.utc)
    seen, out = set(), []
    for p in profiles or ():
        eid = "soc_" + hashlib.sha1(f"{int(chat_id)}|{p['platform']}|{p['url']}|{p['is_guess']}".encode()).hexdigest()[:20]
        if eid in seen:
            continue                                  # idempotent: same profile twice -> one evidence
        seen.add(eid)
        if p["is_guess"]:
            conf = min(p["confidence"] if p["confidence"] is not None else 0.0, GUESS_CONF_CAP)
            q = {"directness": GUESS["directness"], "reliability": GUESS["reliability"]}
        else:
            conf = CONFIRMED["confidence"]
            q = {"directness": CONFIRMED["directness"], "reliability": CONFIRMED["reliability"]}
        out.append(Evidence(
            evidence_id=eid, chat_id=int(chat_id), message_id=message_id, created_at=now,
            source=EvidenceSource.OSINT, evidence_type=EvidenceType.OSINT_SIGNAL,
            value={"platform": p["platform"], "reference_url": p["url"], "is_guess": p["is_guess"]},
            confidence=conf, reliability=q["reliability"], observed_at=now, stage=Stage.UNKNOWN,
            provenance=Provenance(EvidenceSource.OSINT, SOURCE_FAMILY),
            metadata={"source_family": SOURCE_FAMILY, "platform": p["platform"], "is_guess": p["is_guess"],
                      "directness": q["directness"], "freshness": _freshness(p["updated_at"], now),
                      "match_reasons": p["match_reasons"], "adapter_version": ADAPTER_VERSION,
                      "confidence_type": "rule_based_evidence"}))
    return out


def to_refs(evidence_list) -> list:
    """Compact references for the shadow record: no URLs, no usernames, no raw payload."""
    return [{"ref": e.evidence_id, "source_family": SOURCE_FAMILY, "platform": e.metadata.get("platform"),
             "is_guess": bool(e.metadata.get("is_guess")), "confidence": e.confidence}
            for e in evidence_list or ()][:MAX_PROFILES]


async def collect(target: str, *, runner=None, timeout: float | None = None) -> dict:
    """Run the CLI for a URL or a username. {"status": disabled|unavailable|error|ok, "profiles": [...]}.
    Executes nothing unless ARES_SOCIOPATH_ENABLED is true AND ARES_SOCIOPATH_BIN is an executable file.
    `runner` (async callable argv -> stdout str) exists for tests; the default spawns the binary without a shell,
    with an empty environment, no stdin, a timeout and an output cap."""
    if not enabled():
        return {"status": "disabled", "profiles": []}
    exe = binary_path()
    if exe is None or not isinstance(target, str) or not target.strip():
        return {"status": "unavailable", "profiles": []}
    target = target.strip().lstrip("@")
    argv = [exe, "--json"] + (["--guess", target] if "://" not in target else [target])   # never --browser
    try:
        tmo = timeout or float(os.getenv(TIMEOUT_ENV, "30") or 30)
        out = await asyncio.wait_for((runner or _run)(argv), tmo)
    except asyncio.CancelledError:
        raise
    except Exception as e:
        return {"status": "error", "profiles": [], "error": type(e).__name__}
    return {"status": "ok", "profiles": parse_output(out)}


async def _run(argv) -> str:
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin"})
    try:
        data = await proc.stdout.read(MAX_OUTPUT)
        await proc.wait()
    finally:
        if proc.returncode is None:
            proc.kill()
    return data.decode("utf-8", "replace")
