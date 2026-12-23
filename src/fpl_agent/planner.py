from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

from .client import parse_nullable_int, to_float
from .guards import GuardrailViolation, validate_squad_picks, validate_transfer_plan

FDR_MULT = {1: 1.25, 2: 1.12, 3: 1.00, 4: 0.88, 5: 0.76}
HORIZON_WEIGHTS = [1.0, 0.80, 0.65, 0.50]
MIN_TRANSFER_GAIN = 1.5
HIT_TRANSFER_GAIN = 4.5
MIN_CANDIDATE_AVAIL = 0.75


@dataclass(frozen=True)
class TransferMove:
    element_out: int
    element_in: int
    selling_price: int
    purchase_price: int
    gain_4gw: float
    reason: str

    def to_api_dict(self) -> dict[str, int]:
        return {
            "element_out": self.element_out,
            "element_in": self.element_in,
            "selling_price": self.selling_price,
            "purchase_price": self.purchase_price,
        }


@dataclass
class Proposal:
    event_id: int
    free_transfers: int
    bank_tenths: int
    transfers: list[TransferMove]
    next_scores: dict[int, float]
    horizon_scores: dict[int, float]
    suggested_chip: str | None = None
    notes: list[str] = field(default_factory=list)


@dataclass
class ResolvedPlan:
    valid: bool
    errors: list[str]
    transfers: list[TransferMove]
    final_picks: list[dict[str, Any]]
    chip: str | None
    hit_points: int
    remaining_bank_tenths: int
    should_save_team: bool
    notes: list[str] = field(default_factory=list)


def _availability(player: dict[str, Any]) -> tuple[float, float]:
    status = player.get("status", "a")
    chance = parse_nullable_int(player.get("chance_of_playing_next_round"))
    if status == "a":
        return ((chance / 100.0) if chance is not None else 1.0), 1.0
    if status == "d":
        next_av = (chance / 100.0) if chance is not None else 0.5
        return next_av, max(0.7, next_av)
    return 0.0, 0.15


def _build_fixture_index(fixtures: list[dict[str, Any]]) -> dict[int, dict[int, list[tuple[int, bool]]]]:
    idx: dict[int, dict[int, list[tuple[int, bool]]]] = defaultdict(lambda: defaultdict(list))
    for fx in fixtures:
        ev = fx.get("event")
        if ev is None:
            continue
        idx[fx["team_h"]][ev].append((int(fx.get("team_h_difficulty", 3)), True))
        idx[fx["team_a"]][ev].append((int(fx.get("team_a_difficulty", 3)), False))
    return idx


def score_all_players(
    bootstrap: dict[str, Any],
    fixtures: list[dict[str, Any]],
    next_event_id: int,
) -> tuple[dict[int, float], dict[int, float]]:
    completed_events = sum(1 for ev in bootstrap["events"] if ev.get("finished"))
    fixture_idx = _build_fixture_index(fixtures)
    horizon_events = [ev for ev in range(next_event_id, next_event_id + len(HORIZON_WEIGHTS)) if ev <= 38]
    next_scores: dict[int, float] = {}
    horizon_scores: dict[int, float] = {}

    for pl in bootstrap["elements"]:
        pid, etype, team_id = pl["id"], pl["element_type"], pl["team"]
        form = to_float(pl.get("form"))
        ppg = to_float(pl.get("points_per_game"))
        xgi_p90 = to_float(pl.get("expected_goal_involvements_per_90"))
        xgc_p90 = to_float(pl.get("expected_goals_conceded_per_90"))
        minutes = int(pl.get("minutes") or 0)
        underlying = max(0.0, 2.2 - xgc_p90) * 1.6 + xgi_p90 * 2.5 if etype in (1, 2) else xgi_p90 * 4.5
        base = 0.50 * form + 0.35 * ppg + 0.15 * underlying
        if completed_events > 0:
            base *= 0.25 + 0.75 * min(1.0, minutes / (completed_events * 90.0))

        next_av, later_av = _availability(pl)
        gw_scores: list[float] = []
        for idx, ev in enumerate(horizon_events):
            team_fx = fixture_idx.get(team_id, {}).get(ev, [])
            if not team_fx:
                gw_scores.append(0.0)
                continue
            fx_factor = sum(FDR_MULT.get(d, 1.0) + (0.05 if h else -0.04) for d, h in team_fx)
            gw_scores.append(max(0.0, base * fx_factor * (next_av if idx == 0 else later_av)))

        next_scores[pid] = round(gw_scores[0] if gw_scores else 0.0, 3)
        horizon_scores[pid] = round(sum(s * HORIZON_WEIGHTS[i] for i, s in enumerate(gw_scores)), 3)

    return next_scores, horizon_scores


def pick_optimal_lineup(
    squad_ids: list[int],
    next_scores: dict[int, float],
    elements_by_id: dict[int, dict[str, Any]],
) -> list[dict[str, Any]]:
    by_type: dict[int, list[int]] = {1: [], 2: [], 3: [], 4: []}
    for pid in squad_ids:
        by_type[elements_by_id[pid]["element_type"]].append(pid)
    for group in by_type.values():
        group.sort(key=lambda pid: next_scores.get(pid, 0.0), reverse=True)

    best_score, best_split = -1.0, (3, 4, 3)
    for n_def in range(3, 6):
        for n_mid in range(2, 6):
            n_fwd = 10 - n_def - n_mid
            if not (1 <= n_fwd <= 3):
                continue
            xi = [by_type[1][0]] + by_type[2][:n_def] + by_type[3][:n_mid] + by_type[4][:n_fwd]
            total = sum(next_scores.get(pid, 0.0) for pid in xi)
            if total > best_score:
                best_score, best_split = total, (n_def, n_mid, n_fwd)

    n_def, n_mid, n_fwd = best_split
    starters = [by_type[1][0]] + by_type[2][:n_def] + by_type[3][:n_mid] + by_type[4][:n_fwd]
    outfield_bench = sorted(
        by_type[2][n_def:] + by_type[3][n_mid:] + by_type[4][n_fwd:],
        key=lambda pid: next_scores.get(pid, 0.0),
        reverse=True,
    )
    ordered = starters + [by_type[1][1]] + outfield_bench
    ranked_xi = sorted(starters, key=lambda pid: next_scores.get(pid, 0.0), reverse=True)
    captain_id, vice_id = ranked_xi[0], ranked_xi[1]
    return [
        {"element": pid, "position": pos, "is_captain": pid == captain_id, "is_vice_captain": pid == vice_id}
        for pos, pid in enumerate(ordered, start=1)
    ]


def build_proposal(
    my_team: dict[str, Any],
    bootstrap: dict[str, Any],
    fixtures: list[dict[str, Any]],
    next_event_id: int,
    *,
    max_hits: int = 0,
) -> Proposal:
    elements_by_id = {p["id"]: p for p in bootstrap["elements"]}
    next_scores, horizon_scores = score_all_players(bootstrap, fixtures, next_event_id)
    current_picks = my_team.get("picks", [])
    transfers_info = my_team.get("transfers", {})
    bank_tenths = int(transfers_info.get("bank") or 0)
    limit = transfers_info.get("limit")
    made = int(transfers_info.get("made") or 0)
    free_transfers = 0 if limit is None else max(0, int(limit) - made)

    notes: list[str] = []
    if next_event_id in (17, 18, 19):
        available_chips = [
            c.get("name") for c in my_team.get("chips", []) if c.get("status_for_entry") == "available"
        ]
        if available_chips:
            notes.append(f"GW19 expiry heads-up: remaining first-half chips = {', '.join(available_chips)}.")

    working_ids = {p["element"] for p in current_picks}
    selling_price = {p["element"]: int(p["selling_price"]) for p in current_picks}
    club_counts: Counter[int] = Counter(elements_by_id[pid]["team"] for pid in working_ids)
    remaining_bank = bank_tenths
    already_bought: set[int] = set()
    suggested_moves: list[TransferMove] = []

    for step in range(min(free_transfers + max_hits, 2)):
        is_hit = step >= free_transfers
        best_move: TransferMove | None = None
        best_gain = -1.0
        for p_out in sorted(working_ids):
            if p_out in already_bought:
                continue
            out_el = elements_by_id[p_out]
            out_avail, _ = _availability(out_el)
            out_cost = selling_price[p_out]
            max_price = out_cost + remaining_bank
            out_score = horizon_scores.get(p_out, 0.0)
            forced_flag = out_avail == 0.0 and out_el.get("status") in {"i", "s", "u", "n"}

            for in_el in bootstrap["elements"]:
                p_in = in_el["id"]
                if p_in in working_ids or in_el["element_type"] != out_el["element_type"]:
                    continue
                if in_el["now_cost"] > max_price:
                    continue
                in_avail, _ = _availability(in_el)
                if in_avail < MIN_CANDIDATE_AVAIL:
                    continue
                if in_el["team"] != out_el["team"] and club_counts[in_el["team"]] >= 3:
                    continue
                gain = round(horizon_scores.get(p_in, 0.0) - out_score, 2)
                threshold = HIT_TRANSFER_GAIN if is_hit else (0.1 if forced_flag else MIN_TRANSFER_GAIN)
                if gain >= threshold and gain > best_gain:
                    best_gain = gain
                    tag = "Replaces flagged player" if forced_flag else ("Worth -4 hit" if is_hit else "4-GW upgrade")
                    best_move = TransferMove(
                        element_out=p_out,
                        element_in=p_in,
                        selling_price=out_cost,
                        purchase_price=in_el["now_cost"],
                        gain_4gw=gain,
                        reason=f"{tag} (+{gain:.2f} proj)",
                    )
        if best_move is None:
            break
        suggested_moves.append(best_move)
        working_ids.remove(best_move.element_out)
        working_ids.add(best_move.element_in)
        already_bought.add(best_move.element_in)
        club_counts[elements_by_id[best_move.element_out]["team"]] -= 1
        club_counts[elements_by_id[best_move.element_in]["team"]] += 1
        remaining_bank -= best_move.purchase_price - best_move.selling_price

    return Proposal(
        event_id=next_event_id,
        free_transfers=free_transfers,
        bank_tenths=bank_tenths,
        transfers=suggested_moves,
        next_scores=next_scores,
        horizon_scores=horizon_scores,
        suggested_chip=None,
        notes=notes,
    )


def resolve_selection(
    proposal: Proposal,
    my_team: dict[str, Any],
    elements_by_id: dict[int, dict[str, Any]],
    state: dict[str, Any],
    *,
    max_hits: int = 0,
) -> ResolvedPlan:
    current_picks = my_team.get("picks", [])
    selected_transfers = [mv for i, mv in enumerate(proposal.transfers) if state["transfers"][i]]
    chip = proposal.suggested_chip if state.get("chip") and proposal.suggested_chip else None
    notes: list[str] = []

    try:
        tx_check = validate_transfer_plan(
            current_picks,
            proposal.bank_tenths,
            proposal.free_transfers,
            [m.to_api_dict() for m in selected_transfers],
            elements_by_id,
            max_hits=max_hits,
            chip=chip,
        )
    except GuardrailViolation as exc:
        return ResolvedPlan(False, [str(exc)], selected_transfers, [], chip, 0, proposal.bank_tenths, False)

    swap_map = {m.element_out: m.element_in for m in selected_transfers}
    new_squad_ids = [swap_map.get(p["element"], p["element"]) for p in current_picks]
    cur_captain = next(p["element"] for p in current_picks if p.get("is_captain"))
    cur_vice = next(p["element"] for p in current_picks if p.get("is_vice_captain"))
    captain_sold = cur_captain in swap_map or cur_vice in swap_map

    if state.get("lineup", True):
        optimal = pick_optimal_lineup(new_squad_ids, proposal.next_scores, elements_by_id)
        if state.get("captain", True):
            final_picks = optimal
        else:
            starters = {p["element"] for p in optimal if p["position"] <= 11}
            target_c, target_vc = swap_map.get(cur_captain, cur_captain), swap_map.get(cur_vice, cur_vice)
            if target_c in starters and target_vc in starters and target_c != target_vc:
                final_picks = [
                    {**p, "is_captain": p["element"] == target_c, "is_vice_captain": p["element"] == target_vc}
                    for p in optimal
                ]
                if captain_sold:
                    notes.append("Sold captain/VC — armband shifted to incoming replacement.")
            else:
                final_picks = optimal
                notes.append("Old captain/VC moved off XI — reassigned to top starter.")
    else:
        final_picks = [
            {
                "element": swap_map.get(p["element"], p["element"]),
                "position": p["position"],
                "is_captain": bool(p.get("is_captain")),
                "is_vice_captain": bool(p.get("is_vice_captain")),
            }
            for p in sorted(current_picks, key=lambda x: x["position"])
        ]
        if state.get("captain", True):
            starters = sorted(
                [p["element"] for p in final_picks if p["position"] <= 11],
                key=lambda pid: proposal.next_scores.get(pid, 0.0),
                reverse=True,
            )
            final_picks = [
                {**p, "is_captain": p["element"] == starters[0], "is_vice_captain": p["element"] == starters[1]}
                for p in final_picks
            ]
        elif captain_sold:
            notes.append("Sold captain/VC — armband shifted in-place to incoming replacement.")

    try:
        validate_squad_picks(final_picks, elements_by_id)
    except GuardrailViolation as exc:
        return ResolvedPlan(
            False, [str(exc)], selected_transfers, [], chip, tx_check["hit_points"], tx_check["remaining_bank_tenths"], False
        )

    should_save_team = bool(state.get("lineup") or state.get("captain") or chip or captain_sold)
    return ResolvedPlan(
        True, [], selected_transfers, final_picks, chip, tx_check["hit_points"], tx_check["remaining_bank_tenths"], should_save_team, notes
    )
