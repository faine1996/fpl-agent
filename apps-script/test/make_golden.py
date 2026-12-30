"""Regenerate snapshot.json and golden.json: python3 apps-script/test/make_golden.py <team id>

snapshot.json is a trimmed copy of the public FPL API. golden.json is what the original Python planner answers for it.
Needs `pip install -r requirements.txt`.
"""
import json
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parents[1] / "src"))
from fpl_agent.planner import build_proposal, resolve_selection, score_all_players  # noqa: E402

API = "https://fantasy.premierleague.com/api/"
PLAYER = """id code web_name first_name second_name known_name team element_type status news news_added scout_news_link
chance_of_playing_next_round now_cost cost_change_start total_points form points_per_game minutes penalties_order
expected_goal_involvements_per_90 expected_goals_conceded_per_90""".split()


def get(path):
    return json.load(urllib.request.urlopen(API + path))


def main(team_id):
    boot, entry = get("bootstrap-static/"), get(f"entry/{team_id}/")
    gw = next(e["id"] for e in boot["events"] if e["is_next"])
    # Squads are 15 players, but transfers search everyone. Players who never play add size and nothing else.
    picks = get(f"entry/{team_id}/event/{entry['current_event']}/picks/")
    owned = {p["element"] for p in picks["picks"]}
    keep = [p for p in boot["elements"] if p["minutes"] > 0 or p["id"] in owned]
    snap = {
        "gw": gw,
        "bootstrap": {
            "events": [{k: e[k] for k in ("id", "deadline_time", "finished", "is_next")} for e in boot["events"]],
            "teams": [{k: t[k] for k in ("id", "code", "name", "short_name")} for t in boot["teams"]],
            "chips": [{k: c[k] for k in ("name", "start_event", "stop_event")} for c in boot["chips"]],
            "elements": [{k: p[k] for k in PLAYER} for p in keep],
        },
        "fixtures": [
            {k: f[k] for k in ("event", "kickoff_time", "team_h", "team_a", "team_h_difficulty", "team_a_difficulty")}
            for f in get("fixtures/")
        ],
        "entry": {"name": "Demo team", "current_event": entry["current_event"], "started_event": entry["started_event"]},
        "history": {k: get(f"entry/{team_id}/history/")[k] for k in ("current", "chips")},
        "transfers": get(f"entry/{team_id}/transfers/"),
        "picks": picks,
    }
    (HERE / "snapshot.json").write_text(json.dumps(snap, separators=(",", ":"), ensure_ascii=False))

    by_id = {p["id"]: p for p in snap["bootstrap"]["elements"]}
    my_team = {
        "picks": [{**p, "selling_price": by_id[p["element"]]["now_cost"]} for p in picks["picks"]],
        "transfers": {"bank": picks["entry_history"]["bank"], "limit": 0, "made": 0},
        "chips": [],
    }
    order = [p["element"] for p in picks["picks"]]
    starter = by_id[order[9]]["web_name"]
    benched = by_id[order[1]]["web_name"]
    out = {"scores": score_all_players(snap["bootstrap"], snap["fixtures"], gw), "cases": {}}
    cases = {
        "hold": (None, {}),
        "wildcard": ("wildcard", {}),
        "freehit": ("freehit", {}),
        "requests": (None, {"captain": starter, "bench": [benched]}),
    }
    for name, (chip, overrides) in cases.items():
        prop = build_proposal(my_team, snap["bootstrap"], snap["fixtures"], gw, active_chip=chip, gw_overrides=overrides)
        state = {"transfers": [True] * len(prop.transfers), "lineup": True, "captain": True, "chip": bool(chip)}
        plan = resolve_selection(prop, my_team, by_id, state)
        assert plan.valid, plan.errors
        out["cases"][name] = {
            "chip": chip,
            "captain": order[9] if overrides else None,
            "bench": [order[1]] if overrides else [],
            "moves": [[m.element_out, m.element_in, m.gain_4gw] for m in prop.transfers],
            "picks": [[p["element"], p["is_captain"], p["is_vice_captain"]] for p in plan.final_picks],
            "bank": plan.remaining_bank_tenths,
        }
    (HERE / "golden.json").write_text(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main(int(sys.argv[1]))
