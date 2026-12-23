from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

SQUAD_LIMITS = {1: 2, 2: 5, 3: 5, 4: 3}
START_LIMITS = {1: (1, 1), 2: (3, 5), 3: (2, 5), 4: (1, 3)}
MAX_PER_CLUB = 3


class GuardrailViolation(ValueError):
    pass


@dataclass(frozen=True)
class DeadlineWindow:
    deadline_utc: datetime
    minutes_remaining: float
    in_window: bool
    passed: bool


def check_deadline_window(
    deadline_iso: str,
    window_hours: float = 5.0,
    now_utc: datetime | None = None,
) -> DeadlineWindow:
    now = now_utc or datetime.now(timezone.utc)
    deadline = datetime.fromisoformat(deadline_iso.replace("Z", "+00:00")).astimezone(timezone.utc)
    minutes_remaining = (deadline - now).total_seconds() / 60.0
    return DeadlineWindow(
        deadline_utc=deadline,
        minutes_remaining=round(minutes_remaining, 1),
        in_window=0 < minutes_remaining <= window_hours * 60.0,
        passed=minutes_remaining <= 0,
    )


def validate_squad_picks(
    picks: list[dict[str, Any]],
    elements_by_id: dict[int, dict[str, Any]],
) -> None:
    if len(picks) != 15:
        raise GuardrailViolation(f"Expected 15 picks, got {len(picks)}.")
    if len({p["element"] for p in picks}) != 15:
        raise GuardrailViolation("Duplicate player IDs found in squad.")
    if sorted(p["position"] for p in picks) != list(range(1, 16)):
        raise GuardrailViolation("Positions must be unique integers from 1 to 15.")

    squad_types: Counter[int] = Counter()
    start_types: Counter[int] = Counter()
    club_counts: Counter[int] = Counter()
    captains: list[dict[str, Any]] = []
    vice_captains: list[dict[str, Any]] = []

    for pick in picks:
        pid = pick["element"]
        if pid not in elements_by_id:
            raise GuardrailViolation(f"Unknown player ID: {pid}")
        player = elements_by_id[pid]
        etype, club, pos = player["element_type"], player["team"], pick["position"]
        squad_types[etype] += 1
        club_counts[club] += 1
        if pos <= 11:
            start_types[etype] += 1
        elif pos == 12 and etype != 1:
            raise GuardrailViolation("Bench slot 12 must be the backup goalkeeper.")
        if pick.get("is_captain"):
            captains.append(pick)
        if pick.get("is_vice_captain"):
            vice_captains.append(pick)

    for etype, required in SQUAD_LIMITS.items():
        if squad_types[etype] != required:
            raise GuardrailViolation(f"Squad element_type {etype} must have {required}, got {squad_types[etype]}.")
    for etype, (low, high) in START_LIMITS.items():
        if not (low <= start_types[etype] <= high):
            raise GuardrailViolation(f"Starting XI element_type {etype} count {start_types[etype]} outside [{low}, {high}].")
    for club_id, count in club_counts.items():
        if count > MAX_PER_CLUB:
            raise GuardrailViolation(f"Club {club_id} has {count} players (max {MAX_PER_CLUB}).")
    if len(captains) != 1 or captains[0]["position"] > 11:
        raise GuardrailViolation("Must have exactly 1 captain in the starting XI.")
    if len(vice_captains) != 1 or vice_captains[0]["position"] > 11:
        raise GuardrailViolation("Must have exactly 1 vice-captain in the starting XI.")
    if captains[0]["element"] == vice_captains[0]["element"]:
        raise GuardrailViolation("Captain and vice-captain must be different players.")


def validate_transfer_plan(
    current_picks: list[dict[str, Any]],
    bank_tenths: int,
    free_transfers: int,
    transfers: list[dict[str, int]],
    elements_by_id: dict[int, dict[str, Any]],
    *,
    max_hits: int = 0,
    chip: str | None = None,
) -> dict[str, Any]:
    squad_ids = {p["element"] for p in current_picks}
    selling_price_by_id = {p["element"]: p.get("selling_price") for p in current_picks}
    net_spend = 0

    for move in transfers:
        p_out, p_in = move["element_out"], move["element_in"]
        if p_out not in squad_ids:
            raise GuardrailViolation(f"Cannot sell player {p_out}: not in squad.")
        if p_in in squad_ids:
            raise GuardrailViolation(f"Cannot buy player {p_in}: already in squad.")
        if p_in not in elements_by_id:
            raise GuardrailViolation(f"Unknown incoming player ID: {p_in}")
        expected_sell = selling_price_by_id.get(p_out)
        if expected_sell is not None and move["selling_price"] != expected_sell:
            raise GuardrailViolation(f"Selling price mismatch for {p_out}.")
        if move["purchase_price"] != elements_by_id[p_in]["now_cost"]:
            raise GuardrailViolation(f"Purchase price mismatch for {p_in}.")
        squad_ids.remove(p_out)
        squad_ids.add(p_in)
        net_spend += move["purchase_price"] - move["selling_price"]

    if len(squad_ids) != 15:
        raise GuardrailViolation(f"Post-transfer squad size must be 15, got {len(squad_ids)}.")
    if net_spend > bank_tenths:
        raise GuardrailViolation(
            f"Insufficient budget: net spend £{net_spend / 10:.1f}m exceeds bank £{bank_tenths / 10:.1f}m."
        )

    type_counts: Counter[int] = Counter()
    club_counts: Counter[int] = Counter()
    for pid in squad_ids:
        pl = elements_by_id[pid]
        type_counts[pl["element_type"]] += 1
        club_counts[pl["team"]] += 1
    for etype, required in SQUAD_LIMITS.items():
        if type_counts[etype] != required:
            raise GuardrailViolation(f"Post-transfer element_type {etype} must be {required}, got {type_counts[etype]}.")
    for club_id, count in club_counts.items():
        if count > MAX_PER_CLUB:
            raise GuardrailViolation(f"Post-transfer club {club_id} has {count} players (max {MAX_PER_CLUB}).")

    extra_transfers = 0 if chip in {"wildcard", "freehit"} else max(0, len(transfers) - free_transfers)
    hit_points = extra_transfers * 4
    if hit_points > max_hits * 4:
        raise GuardrailViolation(f"Transfer plan takes -{hit_points} pts, exceeding max_hits={max_hits}.")
    return {
        "valid": True,
        "transfers_count": len(transfers),
        "hit_points": hit_points,
        "remaining_bank_tenths": bank_tenths - net_spend,
    }
