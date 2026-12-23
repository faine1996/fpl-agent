from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any

CHIP_ALIASES = {
    "wildcard": "wildcard",
    "wc": "wildcard",
    "3xc": "3xc",
    "tc": "3xc",
    "triple": "3xc",
    "triplecaptain": "3xc",
    "bboost": "bboost",
    "bb": "bboost",
    "benchboost": "bboost",
    "freehit": "freehit",
    "fh": "freehit",
    "none": "",
    "clear": "",
    "off": "",
}

HELP_TEXT = (
    "<b>FPL Agent Commands</b>\n"
    "• <code>/cap Rogers</code> — force captain (add <code>gw18</code> for later GW)\n"
    "• <code>/vc Wirtz</code> — force vice-captain\n"
    "• <code>/start Hill</code> — force into starting XI\n"
    "• <code>/bench Tavernier</code> — force onto bench\n"
    "• <code>/swap Robinson &gt; Vuskovic</code> — force transfer\n"
    "• <code>/chip 18 wildcard</code> — schedule chip (<code>wildcard</code>, <code>3xc</code>, <code>bboost</code>, <code>freehit</code>, <code>none</code>)\n"
    "• <code>/plan 18</code> — send read-only GW18 draft (Wildcard if scheduled)\n"
    "• <code>/preview</code> — read-only draft for next GW\n"
    "• <code>/now</code> — launch live approval prompt immediately\n"
    "• <code>/status</code> — show saved chip plan &amp; overrides\n"
    "• <code>/clear</code> — clear overrides for next GW (or <code>/clear 18</code>)"
)


def norm_text(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", ascii_only).strip().lower()


def load_json_dict(raw: str) -> dict[str, Any]:
    try:
        data = json.loads(raw or "{}")
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        return {}


def find_player_by_name(
    query: str,
    elements: list[dict[str, Any]],
    teams_by_id: dict[int, str],
    *,
    prefer_ids: set[int] | None = None,
) -> tuple[dict[str, Any] | None, str | None]:
    target = norm_text(query)
    if not target:
        return None, "Empty player name."

    def _search(pool: list[dict[str, Any]]) -> list[dict[str, Any]]:
        exact_web = [p for p in pool if norm_text(p.get("web_name", "")) == target]
        if exact_web:
            return exact_web
        exact_full = [
            p for p in pool if norm_text(f"{p.get('first_name', '')} {p.get('second_name', '')}") == target
        ]
        if exact_full:
            return exact_full
        return [
            p
            for p in pool
            if target in norm_text(p.get("web_name", ""))
            or target in norm_text(f"{p.get('first_name', '')} {p.get('second_name', '')}")
        ]

    matches: list[dict[str, Any]] = []
    if prefer_ids:
        preferred_pool = [p for p in elements if p["id"] in prefer_ids]
        matches = _search(preferred_pool)
    if not matches:
        matches = _search(elements)

    if len(matches) == 1:
        return matches[0], None
    if not matches:
        return None, f"No player matched '{query}'."

    sample = ", ".join(
        f"{p['web_name']} ({teams_by_id.get(p['team'], '?')} £{p['now_cost']/10:.1f}m)"
        for p in sorted(matches, key=lambda x: x["now_cost"], reverse=True)[:5]
    )
    return None, f"Multiple matches for '{query}': {sample}. Be more specific."


def _extract_gw(rest: str, default_gw: int) -> tuple[int, str]:
    match = re.search(r"\bgw\s*(\d{1,2})\s*$", rest, re.IGNORECASE)
    if match:
        return int(match.group(1)), rest[: match.start()].strip()
    return default_gw, rest.strip()


@dataclass
class InboxResult:
    chip_plan: dict[str, str]
    overrides: dict[str, Any]
    chip_plan_dirty: bool = False
    overrides_dirty: bool = False
    replies: list[str] = field(default_factory=list)
    preview_gws: list[int] = field(default_factory=list)
    trigger_now: bool = False
    send_status: bool = False


def process_messages(
    messages: list[str],
    next_event_id: int,
    chip_plan: dict[str, Any],
    overrides: dict[str, Any],
) -> InboxResult:
    cp: dict[str, str] = {str(k): str(v) for k, v in chip_plan.items() if v}
    ov: dict[str, Any] = json.loads(json.dumps(overrides))
    res = InboxResult(chip_plan=cp, overrides=ov)

    for raw in messages:
        text = raw.strip()
        if not text.startswith("/"):
            continue
        cmd, _, rest = text.partition(" ")
        cmd = cmd.split("@", 1)[0].lower()
        rest = rest.strip()

        if cmd == "/help":
            res.replies.append(HELP_TEXT)
        elif cmd == "/status":
            res.send_status = True
        elif cmd == "/now":
            res.trigger_now = True
            res.replies.append(f"Launching live approval prompt for GW{next_event_id}...")
        elif cmd == "/preview":
            res.preview_gws.append(next_event_id)
        elif cmd == "/plan":
            tok = re.sub(r"^gw", "", rest.strip(), flags=re.IGNORECASE)
            gw = int(tok) if tok.isdigit() and 1 <= int(tok) <= 38 else next_event_id
            res.preview_gws.append(gw)
        elif cmd == "/chip":
            parts = rest.split()
            if len(parts) == 1:
                gw, raw_chip = next_event_id, parts[0].lower()
            elif len(parts) >= 2:
                tok = re.sub(r"^gw", "", parts[0], flags=re.IGNORECASE)
                if not tok.isdigit() or not (1 <= int(tok) <= 38):
                    res.replies.append("Usage: <code>/chip 18 wildcard</code>")
                    continue
                gw, raw_chip = int(tok), parts[1].lower()
            else:
                res.replies.append("Usage: <code>/chip 18 wildcard</code>")
                continue

            chip_key = CHIP_ALIASES.get(raw_chip)
            if chip_key is None:
                res.replies.append(f"Unknown chip '{raw_chip}'. Use: wildcard, 3xc, bboost, freehit, or none.")
                continue
            if chip_key:
                res.chip_plan[str(gw)] = chip_key
                res.replies.append(f"Saved chip plan: <b>GW{gw} → {chip_key}</b>.")
            else:
                res.chip_plan.pop(str(gw), None)
                res.replies.append(f"Cleared chip plan for <b>GW{gw}</b>.")
            res.chip_plan_dirty = True
        elif cmd in {"/cap", "/captain"}:
            gw, name = _extract_gw(rest, next_event_id)
            if not name:
                res.replies.append("Usage: <code>/cap Rogers</code>")
                continue
            entry = res.overrides.setdefault(str(gw), {})
            entry["captain"] = name
            res.overrides_dirty = True
            res.replies.append(f"Saved GW{gw} override: <b>Captain → {name}</b>.")
        elif cmd in {"/vc", "/vice"}:
            gw, name = _extract_gw(rest, next_event_id)
            if not name:
                res.replies.append("Usage: <code>/vc Wirtz</code>")
                continue
            entry = res.overrides.setdefault(str(gw), {})
            entry["vice"] = name
            res.overrides_dirty = True
            res.replies.append(f"Saved GW{gw} override: <b>Vice-Captain → {name}</b>.")
        elif cmd == "/start":
            gw, name = _extract_gw(rest, next_event_id)
            if not name:
                res.replies.append("Usage: <code>/start Hill</code>")
                continue
            entry = res.overrides.setdefault(str(gw), {})
            starts = [x for x in entry.get("start", []) if norm_text(x) != norm_text(name)]
            benches = [x for x in entry.get("bench", []) if norm_text(x) != norm_text(name)]
            starts.append(name)
            entry["start"] = starts
            entry["bench"] = benches
            res.overrides_dirty = True
            res.replies.append(f"Saved GW{gw} override: <b>Start → {name}</b>.")
        elif cmd == "/bench":
            gw, name = _extract_gw(rest, next_event_id)
            if not name:
                res.replies.append("Usage: <code>/bench Tavernier</code>")
                continue
            entry = res.overrides.setdefault(str(gw), {})
            benches = [x for x in entry.get("bench", []) if norm_text(x) != norm_text(name)]
            starts = [x for x in entry.get("start", []) if norm_text(x) != norm_text(name)]
            benches.append(name)
            entry["bench"] = benches
            entry["start"] = starts
            res.overrides_dirty = True
            res.replies.append(f"Saved GW{gw} override: <b>Bench → {name}</b>.")
        elif cmd in {"/swap", "/transfer"}:
            gw, body = _extract_gw(rest, next_event_id)
            parts = re.split(r"\s*(?:->|→|>|\bto\b)\s*", body, maxsplit=1)
            if len(parts) != 2 or not parts[0].strip() or not parts[1].strip():
                res.replies.append("Usage: <code>/swap Robinson &gt; Vuskovic</code>")
                continue
            p_out, p_in = parts[0].strip(), parts[1].strip()
            entry = res.overrides.setdefault(str(gw), {})
            tx_list = list(entry.get("transfers", []))
            tx_list.append({"out": p_out, "in": p_in})
            entry["transfers"] = tx_list
            res.overrides_dirty = True
            res.replies.append(f"Saved GW{gw} transfer override: <b>{p_out} → {p_in}</b>.")
        elif cmd == "/clear":
            tok = re.sub(r"^gw", "", rest.strip(), flags=re.IGNORECASE)
            gw = int(tok) if tok.isdigit() else next_event_id
            res.overrides.pop(str(gw), None)
            res.overrides_dirty = True
            res.replies.append(f"Cleared all overrides for <b>GW{gw}</b>.")
        else:
            res.replies.append(f"Unknown command <code>{cmd}</code>. Send <code>/help</code> for the list.")

    return res
