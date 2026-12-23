from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

from .client import parse_nullable_int, to_float
from .commands import find_player_by_name
from .guards import GuardrailViolation, SQUAD_LIMITS, validate_squad_picks, validate_transfer_plan

FDR_MULT = {1: 1.25, 2: 1.12, 3: 1.00, 4: 0.88, 5: 0.76}
HORIZON_WEIGHTS_4 = [1.0, 0.80, 0.65, 0.50]
HORIZON_WEIGHTS_6 = [1.0, 0.85, 0.72, 0.60, 0.50, 0.42]
MIN_TRANSFER_GAIN = 1.5
HIT_TRANSFER_GAIN = 4.5
MIN_CANDIDATE_AVAIL = 0.75
CAPTAIN_CEILING_MULT = {1: 0.0, 2: 0.90, 3: 1.08, 4: 1.12}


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
    captain_scores: dict[int, float] = field(default_factory=dict)
    suggested_chip: str | None = None
    override_captain: int | None = None
    override_vice: int | None = None
    override_start: list[int] = field(default_factory=list)
    override_bench: list[int] = field(default_factory=list)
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
        return next_av, max(0.75, next_av)
    if status == "s":
        news = str(player.get("news") or "").lower()
        later_av = 0.35 if ("3" in news or "three" in news or "violent" in news) else 0.75
        return 0.0, later_av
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
    target_event_id: int,
    *,
    horizon_weights: list[float] | None = None,
) -> tuple[dict[int, float], dict[int, float], dict[int, float]]:
    weights = horizon_weights or HORIZON_WEIGHTS_4
    completed_events = sum(1 for ev in bootstrap["events"] if ev.get("finished"))
    fixture_idx = _build_fixture_index(fixtures)
    horizon_events = [ev for ev in range(target_event_id, target_event_id + len(weights)) if ev <= 38]
    next_scores: dict[int, float] = {}
    horizon_scores: dict[int, float] = {}
    captain_scores: dict[int, float] = {}

    for pl in bootstrap["elements"]:
        pid, etype, team_id = pl["id"], pl["element_type"], pl["team"]
        form = to_float(pl.get("form"))
        ppg = to_float(pl.get("points_per_game"))
        xgi_p90 = to_float(pl.get("expected_goal_involvements_per_90"))
        xgc_p90 = to_float(pl.get("expected_goals_conceded_per_90"))
        minutes = int(pl.get("minutes") or 0)

        if etype in (1, 2):
            underlying = max(0.0, 1.8 - xgc_p90) * 1.1 + xgi_p90 * 3.0
        else:
            underlying = xgi_p90 * 4.5

        base = 0.50 * form + 0.35 * ppg + 0.15 * underlying
        if completed_events > 0:
            min_share = min(1.0, minutes / (completed_events * 90.0))
            base *= 0.55 + 0.45 * min_share

        next_av, later_av = _availability(pl)
        gw_scores: list[float] = []
        next_fx_factor = 1.0
        for idx, ev in enumerate(horizon_events):
            team_fx = fixture_idx.get(team_id, {}).get(ev, [])
            if not team_fx:
                gw_scores.append(0.0)
                if idx == 0:
                    next_fx_factor = 0.0
                continue
            fx_factor = sum(FDR_MULT.get(d, 1.0) + (0.05 if h else -0.04) for d, h in team_fx)
            if idx == 0:
                next_fx_factor = fx_factor
            gw_scores.append(max(0.0, base * fx_factor * (next_av if idx == 0 else later_av)))

        next_score = gw_scores[0] if gw_scores else 0.0
        next_scores[pid] = round(next_score, 3)
        horizon_scores[pid] = round(sum(s * weights[i] for i, s in enumerate(gw_scores)), 3)
        xgi_upside = xgi_p90 * 2.5 * next_fx_factor * next_av
        captain_scores[pid] = round((next_score + xgi_upside) * CAPTAIN_CEILING_MULT.get(etype, 1.0), 3)

    return next_scores, horizon_scores, captain_scores


def _rank_captains(
    starters: list[int],
    next_scores: dict[int, float],
    captain_scores: dict[int, float],
    elements_by_id: dict[int, dict[str, Any]],
    *,
    preferred_c: int | None = None,
    preferred_vc: int | None = None,
) -> tuple[int, int]:
    outfield = [pid for pid in starters if elements_by_id[pid]["element_type"] != 1]
    pool = outfield if len(outfield) >= 2 else starters
    score_map = captain_scores if captain_scores else next_scores
    ranked = sorted(pool, key=lambda pid: (score_map.get(pid, 0.0), next_scores.get(pid, 0.0)), reverse=True)
    cap = preferred_c if preferred_c in starters else ranked[0]
    vc = preferred_vc if (preferred_vc in starters and preferred_vc != cap) else next(pid for pid in ranked if pid != cap)
    return cap, vc


def pick_optimal_lineup(
    squad_ids: list[int],
    next_scores: dict[int, float],
    captain_scores: dict[int, float],
    elements_by_id: dict[int, dict[str, Any]],
    *,
    override_start: list[int] | None = None,
    override_bench: list[int] | None = None,
    override_captain: int | None = None,
    override_vice: int | None = None,
) -> list[dict[str, Any]]:
    start_set = set(override_start or [])
    bench_set = set(override_bench or [])

    def _priority(pid: int) -> float:
        base = next_scores.get(pid, 0.0)
        if pid in start_set:
            return base + 1000.0
        if pid in bench_set:
            return base - 1000.0
        return base

    by_type: dict[int, list[int]] = {1: [], 2: [], 3: [], 4: []}
    for pid in squad_ids:
        by_type[elements_by_id[pid]["element_type"]].append(pid)
    for group in by_type.values():
        group.sort(key=_priority, reverse=True)

    best_prio, best_split = -1e9, (3, 4, 3)
    for n_def in range(3, 6):
        for n_mid in range(2, 6):
            n_fwd = 10 - n_def - n_mid
            if not (1 <= n_fwd <= 3):
                continue
            xi = [by_type[1][0]] + by_type[2][:n_def] + by_type[3][:n_mid] + by_type[4][:n_fwd]
            total = sum(_priority(pid) for pid in xi)
            if total > best_prio:
                best_prio, best_split = total, (n_def, n_mid, n_fwd)

    n_def, n_mid, n_fwd = best_split
    starters = [by_type[1][0]] + by_type[2][:n_def] + by_type[3][:n_mid] + by_type[4][:n_fwd]
    outfield_bench = sorted(
        by_type[2][n_def:] + by_type[3][n_mid:] + by_type[4][n_fwd:],
        key=lambda pid: (0 if pid in bench_set else 1, next_scores.get(pid, 0.0)),
        reverse=True,
    )
    ordered = starters + [by_type[1][1]] + outfield_bench
    captain_id, vice_id = _rank_captains(
        starters,
        next_scores,
        captain_scores,
        elements_by_id,
        preferred_c=override_captain,
        preferred_vc=override_vice,
    )
    return [
        {"element": pid, "position": pos, "is_captain": pid == captain_id, "is_vice_captain": pid == vice_id}
        for pos, pid in enumerate(ordered, start=1)
    ]


def _build_wildcard_transfers(
    current_picks: list[dict[str, Any]],
    bank_tenths: int,
    bootstrap: dict[str, Any],
    obj_scores: dict[int, float],
    locked_in_ids: set[int],
) -> list[TransferMove]:
    elements_by_id = {p["id"]: p for p in bootstrap["elements"]}
    selling_price = {p["element"]: int(p["selling_price"]) for p in current_picks}
    total_budget = sum(selling_price.values()) + bank_tenths

    def _eff_cost(pid: int) -> int:
        return selling_price[pid] if pid in selling_price else int(elements_by_id[pid]["now_cost"])

    # Build a cheap valid 15-player seed honoring locked_in_ids first.
    squad: list[int] = []
    club_counts: Counter[int] = Counter()
    type_counts: Counter[int] = Counter()
    for pid in sorted(locked_in_ids):
        el = elements_by_id[pid]
        if type_counts[el["element_type"]] < SQUAD_LIMITS[el["element_type"]] and club_counts[el["team"]] < 3:
            squad.append(pid)
            type_counts[el["element_type"]] += 1
            club_counts[el["team"]] += 1

    for etype, needed in SQUAD_LIMITS.items():
        if type_counts[etype] >= needed:
            continue
        candidates = sorted(
            [p for p in bootstrap["elements"] if p["element_type"] == etype and p["id"] not in squad],
            key=lambda p: (0 if _availability(p)[0] >= MIN_CANDIDATE_AVAIL else 1, _eff_cost(p["id"])),
        )
        for cand in candidates:
            if type_counts[etype] >= needed:
                break
            if club_counts[cand["team"]] >= 3:
                continue
            squad.append(cand["id"])
            type_counts[etype] += 1
            club_counts[cand["team"]] += 1

    remaining_budget = total_budget - sum(_eff_cost(pid) for pid in squad)
    pool_by_type: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for el in bootstrap["elements"]:
        next_av, later_av = _availability(el)
        if next_av >= MIN_CANDIDATE_AVAIL or later_av >= 0.9:
            pool_by_type[el["element_type"]].append(el)

    # Coordinate ascent: maximize total horizon score within budget and club cap.
    for phase in ("ratio", "raw"):
        for _ in range(50):
            best_swap: tuple[int, int, int, float] | None = None
            best_metric = 1e-6
            squad_set = set(squad)
            for idx, pid_out in enumerate(squad):
                if pid_out in locked_in_ids:
                    continue
                out_el = elements_by_id[pid_out]
                out_cost = _eff_cost(pid_out)
                out_score = obj_scores.get(pid_out, 0.0)
                max_cost = out_cost + remaining_budget
                for cand in pool_by_type[out_el["element_type"]]:
                    pid_in = cand["id"]
                    if pid_in in squad_set:
                        continue
                    in_cost = _eff_cost(pid_in)
                    if in_cost > max_cost:
                        continue
                    if cand["team"] != out_el["team"] and club_counts[cand["team"]] >= 3:
                        continue
                    gain = obj_scores.get(pid_in, 0.0) - out_score
                    if gain <= 0.05:
                        continue
                    diff = in_cost - out_cost
                    metric = (gain / max(1, diff)) if (phase == "ratio" and diff > 0) else gain
                    if metric > best_metric:
                        best_metric = metric
                        best_swap = (idx, pid_out, pid_in, gain)
            if best_swap is None:
                break
            idx, pid_out, pid_in, _ = best_swap
            old_cost, new_cost = _eff_cost(pid_out), _eff_cost(pid_in)
            club_counts[elements_by_id[pid_out]["team"]] -= 1
            club_counts[elements_by_id[pid_in]["team"]] += 1
            squad[idx] = pid_in
            remaining_budget -= new_cost - old_cost

    old_ids = {p["element"] for p in current_picks}
    new_ids = set(squad)
    moves: list[TransferMove] = []
    for etype in (1, 2, 3, 4):
        outs = sorted(
            [pid for pid in old_ids - new_ids if elements_by_id[pid]["element_type"] == etype],
            key=lambda pid: obj_scores.get(pid, 0.0),
        )
        ins = sorted(
            [pid for pid in new_ids - old_ids if elements_by_id[pid]["element_type"] == etype],
            key=lambda pid: obj_scores.get(pid, 0.0),
            reverse=True,
        )
        for p_out, p_in in zip(outs, ins):
            gain = round(obj_scores.get(p_in, 0.0) - obj_scores.get(p_out, 0.0), 2)
            moves.append(
                TransferMove(
                    element_out=p_out,
                    element_in=p_in,
                    selling_price=selling_price[p_out],
                    purchase_price=int(elements_by_id[p_in]["now_cost"]),
                    gain_4gw=gain,
                    reason=f"Chip rebuild ({gain:+.2f} proj)",
                )
            )
    return moves


def build_proposal(
    my_team: dict[str, Any],
    bootstrap: dict[str, Any],
    fixtures: list[dict[str, Any]],
    target_event_id: int,
    *,
    max_hits: int = 0,
    active_chip: str | None = None,
    gw_overrides: dict[str, Any] | None = None,
) -> Proposal:
    elements = bootstrap["elements"]
    elements_by_id = {p["id"]: p for p in elements}
    teams_by_id = {t["id"]: t["short_name"] for t in bootstrap["teams"]}
    ov = gw_overrides or {}

    use_6gw = active_chip == "wildcard"
    next_scores, horizon_scores, captain_scores = score_all_players(
        bootstrap,
        fixtures,
        target_event_id,
        horizon_weights=HORIZON_WEIGHTS_6 if use_6gw else HORIZON_WEIGHTS_4,
    )
    current_picks = my_team.get("picks", [])
    transfers_info = my_team.get("transfers", {})
    bank_tenths = int(transfers_info.get("bank") or 0)
    limit = transfers_info.get("limit")
    made = int(transfers_info.get("made") or 0)
    free_transfers = 0 if limit is None else max(0, int(limit) - made)

    notes: list[str] = []
    if target_event_id in (17, 18, 19):
        available_chips = [
            c.get("name") for c in my_team.get("chips", []) if c.get("status_for_entry") == "available"
        ]
        if available_chips:
            notes.append(f"GW19 expiry heads-up: remaining first-half chips = {', '.join(available_chips)}.")

    current_ids = {p["element"] for p in current_picks}
    selling_price = {p["element"]: int(p["selling_price"]) for p in current_picks}
    working_ids = set(current_ids)
    club_counts: Counter[int] = Counter(elements_by_id[pid]["team"] for pid in working_ids)
    remaining_bank = bank_tenths
    already_bought: set[int] = set()
    suggested_moves: list[TransferMove] = []

    if active_chip in {"wildcard", "freehit"}:
        locked_in: set[int] = set()
        for raw_tx in ov.get("transfers", []):
            in_el, err = find_player_by_name(raw_tx.get("in", ""), elements, teams_by_id)
            if in_el is not None:
                locked_in.add(in_el["id"])
            elif err:
                notes.append(f"Override ignored: {err}")
        obj = next_scores if active_chip == "freehit" else horizon_scores
        suggested_moves = _build_wildcard_transfers(current_picks, bank_tenths, bootstrap, obj, locked_in)
        horizon_label = "1-GW" if active_chip == "freehit" else "6-GW"
        notes.append(f"Chip plan active: {active_chip} ({horizon_label} optimal squad, {len(suggested_moves)} transfers).")
    else:
        for raw_tx in ov.get("transfers", []):
            out_el, err_out = find_player_by_name(raw_tx.get("out", ""), elements, teams_by_id, prefer_ids=working_ids)
            in_el, err_in = find_player_by_name(raw_tx.get("in", ""), elements, teams_by_id)
            if out_el is None or in_el is None:
                notes.append(f"Transfer override skipped: {err_out or err_in}")
                continue
            p_out, p_in = out_el["id"], in_el["id"]
            if p_out not in working_ids or p_in in working_ids:
                notes.append(f"Transfer override skipped: {out_el['web_name']} → {in_el['web_name']} not valid.")
                continue
            if out_el["element_type"] != in_el["element_type"]:
                notes.append(f"Transfer override skipped: position mismatch {out_el['web_name']} → {in_el['web_name']}.")
                continue
            cost_diff = int(in_el["now_cost"]) - selling_price[p_out]
            if cost_diff > remaining_bank:
                notes.append(f"Transfer override skipped: {in_el['web_name']} exceeds bank.")
                continue
            if in_el["team"] != out_el["team"] and club_counts[in_el["team"]] >= 3:
                notes.append(f"Transfer override skipped: max 3 players from {teams_by_id[in_el['team']]}.")
                continue
            gain = round(horizon_scores.get(p_in, 0.0) - horizon_scores.get(p_out, 0.0), 2)
            suggested_moves.append(
                TransferMove(p_out, p_in, selling_price[p_out], int(in_el["now_cost"]), gain, f"Manual override ({gain:+.2f} proj)")
            )
            working_ids.remove(p_out)
            working_ids.add(p_in)
            already_bought.add(p_in)
            club_counts[out_el["team"]] -= 1
            club_counts[in_el["team"]] += 1
            remaining_bank -= cost_diff

        auto_slots = max(0, min(free_transfers + max_hits, 2) - len(suggested_moves))
        for step in range(auto_slots):
            is_hit = (len(suggested_moves) + step) >= free_transfers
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
                forced_flag = out_avail == 0.0 and out_el.get("status") in {"i", "u", "n"}

                for in_el in elements:
                    p_in = in_el["id"]
                    if p_in in working_ids or in_el["element_type"] != out_el["element_type"]:
                        continue
                    if in_el["now_cost"] > max_price:
                        continue
                    if _availability(in_el)[0] < MIN_CANDIDATE_AVAIL:
                        continue
                    if in_el["team"] != out_el["team"] and club_counts[in_el["team"]] >= 3:
                        continue
                    gain = round(horizon_scores.get(p_in, 0.0) - out_score, 2)
                    threshold = HIT_TRANSFER_GAIN if is_hit else (0.1 if forced_flag else MIN_TRANSFER_GAIN)
                    if gain >= threshold and gain > best_gain:
                        best_gain = gain
                        tag = "Replaces flagged player" if forced_flag else ("Worth -4 hit" if is_hit else "4-GW upgrade")
                        best_move = TransferMove(
                            p_out, p_in, out_cost, int(in_el["now_cost"]), gain, f"{tag} (+{gain:.2f} proj)"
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

    if active_chip in {"3xc", "bboost"}:
        notes.append(f"Chip plan active: {active_chip}.")

    post_ids = set(current_ids)
    for mv in suggested_moves:
        post_ids.discard(mv.element_out)
        post_ids.add(mv.element_in)

    ov_cap = ov_vc = None
    ov_starts: list[int] = []
    ov_benches: list[int] = []

    if ov.get("captain"):
        el, err = find_player_by_name(ov["captain"], elements, teams_by_id, prefer_ids=post_ids)
        if el:
            ov_cap = el["id"]
            notes.append(f"Override: Captain → {el['web_name']}")
        elif err:
            notes.append(f"Captain override ignored: {err}")
    if ov.get("vice"):
        el, err = find_player_by_name(ov["vice"], elements, teams_by_id, prefer_ids=post_ids)
        if el:
            ov_vc = el["id"]
            notes.append(f"Override: Vice-Captain → {el['web_name']}")
        elif err:
            notes.append(f"Vice override ignored: {err}")
    for name in ov.get("start", []):
        el, err = find_player_by_name(name, elements, teams_by_id, prefer_ids=post_ids)
        if el:
            ov_starts.append(el["id"])
            notes.append(f"Override: Start → {el['web_name']}")
        elif err:
            notes.append(f"Start override ignored: {err}")
    for name in ov.get("bench", []):
        el, err = find_player_by_name(name, elements, teams_by_id, prefer_ids=post_ids)
        if el:
            ov_benches.append(el["id"])
            notes.append(f"Override: Bench → {el['web_name']}")
        elif err:
            notes.append(f"Bench override ignored: {err}")

    return Proposal(
        event_id=target_event_id,
        free_transfers=free_transfers,
        bank_tenths=bank_tenths,
        transfers=suggested_moves,
        next_scores=next_scores,
        horizon_scores=horizon_scores,
        captain_scores=captain_scores,
        suggested_chip=active_chip,
        override_captain=ov_cap,
        override_vice=ov_vc,
        override_start=ov_starts,
        override_bench=ov_benches,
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
        optimal = pick_optimal_lineup(
            new_squad_ids,
            proposal.next_scores,
            proposal.captain_scores,
            elements_by_id,
            override_start=proposal.override_start,
            override_bench=proposal.override_bench,
            override_captain=proposal.override_captain if state.get("captain", True) else None,
            override_vice=proposal.override_vice if state.get("captain", True) else None,
        )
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
            starters = [p["element"] for p in final_picks if p["position"] <= 11]
            cap_id, vc_id = _rank_captains(
                starters,
                proposal.next_scores,
                proposal.captain_scores,
                elements_by_id,
                preferred_c=proposal.override_captain,
                preferred_vc=proposal.override_vice,
            )
            final_picks = [
                {**p, "is_captain": p["element"] == cap_id, "is_vice_captain": p["element"] == vc_id}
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
