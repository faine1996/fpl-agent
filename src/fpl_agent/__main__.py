from __future__ import annotations

import argparse
import sys
from dataclasses import replace

from .auth import FPLAuthError, refresh_access_token, rotate_github_secret, set_github_variable
from .client import FPLClient, FPLClientError
from .config import Config
from .guards import GuardrailViolation, check_deadline_window
from .planner import build_proposal
from .telegram_ui import TelegramClient, TelegramError, run_approval_loop


def _build_authed_client(config: Config, tg: TelegramClient | None = None) -> tuple[FPLClient, Config]:
    if config.refresh_token:
        result = refresh_access_token(config)
        if result.refresh_token and result.refresh_token != config.refresh_token:
            ok, msg = rotate_github_secret("FPL_REFRESH_TOKEN", result.refresh_token, config)
            print(msg)
            if not ok and tg is not None:
                tg.send_text(f"⚠️ FPL refresh token rotated, but secret update failed: {msg}")
        config = replace(config, access_token=result.access_token)
    elif not config.access_token:
        raise FPLAuthError("Set either FPL_REFRESH_TOKEN or FPL_ACCESS_TOKEN.")
    return FPLClient(config), config


def cmd_run(config: Config, force: bool, dry_run_override: bool) -> int:
    if dry_run_override:
        config = replace(config, dry_run=True)
    public_client = FPLClient(config)
    ev = public_client.get_next_event()
    event_id = int(ev["id"])
    window = check_deadline_window(ev["deadline_time"], config.deadline_window_hours)

    if window.passed:
        print(f"{ev['name']} deadline already passed. Exiting.")
        return 0
    if not force and config.last_handled_gw == event_id:
        print(f"{ev['name']} already handled (FPL_LAST_HANDLED_GW={event_id}). Exiting.")
        return 0
    if not force and not window.in_window:
        print(f"{ev['name']} is {window.minutes_remaining:.1f}m away (outside {config.deadline_window_hours:.1f}h window). Exiting.")
        return 0

    tg = TelegramClient(config)
    try:
        client, config = _build_authed_client(config, tg=tg)
        bootstrap = client.get_bootstrap_static()
        fixtures = client.get_fixtures()
        my_team = client.get_my_team()
    except (FPLAuthError, FPLClientError) as exc:
        tg.send_text(
            f"🚨 <b>FPL Agent Auth/API Alert (GW{event_id})</b>\n"
            f"Deadline in {window.minutes_remaining:.0f} min.\n"
            f"Error: <code>{exc}</code>\n"
            "Refresh FPL_REFRESH_TOKEN in GitHub Secrets or set your team manually."
        )
        raise

    elements_by_id = {p["id"]: p for p in bootstrap["elements"]}
    teams_by_id = {t["id"]: t["short_name"] for t in bootstrap["teams"]}
    proposal = build_proposal(my_team, bootstrap, fixtures, event_id, max_hits=config.max_hits)

    outcome, plan = run_approval_loop(tg, config, proposal, my_team, elements_by_id, teams_by_id)
    if outcome == "timeout":
        return 0
    if outcome == "skip":
        if not config.dry_run:
            _, msg = set_github_variable("FPL_LAST_HANDLED_GW", str(event_id), config)
            print(msg)
        return 0

    assert plan is not None
    if plan.transfers:
        try:
            client.make_transfers(
                [m.to_api_dict() for m in plan.transfers],
                event_id,
                chip=plan.chip if plan.chip in {"wildcard", "freehit"} else None,
                dry_run=config.dry_run,
            )
        except FPLClientError as exc:
            tg.send_text(f"🚨 <b>GW{event_id} transfer POST failed:</b> <code>{exc}</code>\nCheck FPL app.")
            return 1
    if plan.should_save_team:
        try:
            client.save_team(
                plan.final_picks,
                chip=plan.chip if plan.chip in {"bboost", "3xc"} else None,
                dry_run=config.dry_run,
            )
        except FPLClientError as exc:
            tg.send_text(
                f"🚨 <b>GW{event_id} lineup save FAILED</b> (transfers committed={len(plan.transfers)}).\n"
                f"Error: <code>{exc}</code>\nOpen the FPL app to set your XI/captain."
            )
            return 1

    label = "DRY RUN completed (nothing posted)" if config.dry_run else "Changes committed"
    tg.send_text(
        f"✅ <b>GW{event_id} — {label}</b>\n"
        f"Transfers: <b>{len(plan.transfers)}</b> | Lineup saved: <b>{plan.should_save_team}</b> | Hits: <b>-{plan.hit_points}</b>"
    )
    if not config.dry_run:
        _, msg = set_github_variable("FPL_LAST_HANDLED_GW", str(event_id), config)
        print(msg)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Autonomous cloud FPL agent")
    sub = parser.add_subparsers(dest="command", required=True)
    run_p = sub.add_parser("run", help="Run deadline-gated Telegram approval loop")
    run_p.add_argument("--force", action="store_true")
    run_p.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    try:
        config = Config.from_env()
        if args.command == "run":
            return cmd_run(config, force=args.force, dry_run_override=args.dry_run)
    except (ValueError, FPLAuthError, FPLClientError, GuardrailViolation, TelegramError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
