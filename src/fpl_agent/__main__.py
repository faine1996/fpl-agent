from __future__ import annotations

import argparse
import html
import json
import sys
from dataclasses import replace

from .auth import FPLAuthError, refresh_access_token, rotate_github_secret, set_github_variable
from .client import FPLClient, FPLClientError
from .commands import load_json_dict, process_messages
from .config import Config
from .guards import GuardrailViolation, check_deadline_window
from .planner import build_proposal, resolve_selection
from .telegram_ui import TelegramClient, TelegramError, render_proposal, run_approval_loop


def _build_authed_client(config: Config, tg: TelegramClient | None = None) -> tuple[FPLClient, Config]:
    if config.refresh_token:
        result = refresh_access_token(config)
        if result.refresh_token and result.refresh_token != config.refresh_token:
            ok, msg = rotate_github_secret("FPL_REFRESH_TOKEN", result.refresh_token, config)
            print(msg)
            if not ok and tg is not None:
                tg.send_text(f"⚠️ FPL refresh token rotated, but secret update failed: {html.escape(msg)}")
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

    tg = TelegramClient(config) if (config.telegram_bot_token and config.telegram_chat_id) else None
    chip_plan = load_json_dict(config.chip_plan_json)
    overrides = load_json_dict(config.overrides_json)
    preview_gws: list[int] = []
    trigger_now = False
    tg_offset = 0

    if tg is not None:
        messages, tg_offset = tg.fetch_pending_messages()
        if messages:
            inbox = process_messages(messages, event_id, chip_plan, overrides)
            chip_plan, overrides = inbox.chip_plan, inbox.overrides
            save_ok = True
            if inbox.chip_plan_dirty:
                ok, msg = set_github_variable("FPL_CHIP_PLAN", json.dumps(chip_plan, sort_keys=True), config)
                print(msg)
                if not ok:
                    save_ok = False
                    inbox.replies.append(f"⚠️ Could not save FPL_CHIP_PLAN: {html.escape(msg)}")
            if inbox.overrides_dirty:
                ok, msg = set_github_variable("FPL_OVERRIDES", json.dumps(overrides, sort_keys=True), config)
                print(msg)
                if not ok:
                    save_ok = False
                    inbox.replies.append(f"⚠️ Could not save FPL_OVERRIDES: {html.escape(msg)}")
            if save_ok:
                tg.ack_updates(tg_offset)
            if inbox.send_status:
                inbox.replies.append(
                    f"<b>FPL Agent Status</b>\n"
                    f"Next GW: <b>GW{event_id}</b> ({window.minutes_remaining:.0f} min to deadline)\n"
                    f"Dry run: <b>{config.dry_run}</b>\n"
                    f"Chip plan: <code>{html.escape(json.dumps(chip_plan))}</code>\n"
                    f"Overrides: <code>{html.escape(json.dumps(overrides))}</code>"
                )
            if inbox.replies:
                tg.send_text("\n".join(inbox.replies))
            preview_gws = list(dict.fromkeys(inbox.preview_gws))
            trigger_now = inbox.trigger_now
        elif tg_offset > 0:
            tg.ack_updates(tg_offset)

    should_run_approval = force or trigger_now or (
        not window.passed and config.last_handled_gw != event_id and window.in_window
    )
    if not should_run_approval and not preview_gws:
        if window.passed:
            print(f"{ev['name']} deadline already passed. Exiting.")
        elif config.last_handled_gw == event_id:
            print(f"{ev['name']} already handled (FPL_LAST_HANDLED_GW={event_id}). Exiting.")
        else:
            print(f"{ev['name']} is {window.minutes_remaining:.1f}m away (outside {config.deadline_window_hours:.1f}h window). Exiting.")
        return 0

    if tg is None:
        raise TelegramError("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set.")

    try:
        client, config = _build_authed_client(config, tg=tg)
        bootstrap = client.get_bootstrap_static()
        fixtures = client.get_fixtures()
        my_team = client.get_my_team()
    except (FPLAuthError, FPLClientError) as exc:
        tg.send_text(
            f"🚨 <b>FPL Agent Auth/API Alert (GW{event_id})</b>\n"
            f"Deadline in {window.minutes_remaining:.0f} min.\n"
            f"Error: <code>{html.escape(str(exc))}</code>\n"
            "Refresh FPL_REFRESH_TOKEN in GitHub Secrets or set your team manually."
        )
        raise

    elements_by_id = {p["id"]: p for p in bootstrap["elements"]}
    teams_by_id = {t["id"]: t["short_name"] for t in bootstrap["teams"]}

    for pgw in preview_gws:
        p_prop = build_proposal(
            my_team,
            bootstrap,
            fixtures,
            pgw,
            max_hits=config.max_hits,
            active_chip=chip_plan.get(str(pgw)) or None,
            gw_overrides=overrides.get(str(pgw)),
        )
        p_state = {
            "transfers": [True] * len(p_prop.transfers),
            "lineup": True,
            "captain": True,
            "chip": bool(p_prop.suggested_chip),
        }
        p_plan = resolve_selection(p_prop, my_team, elements_by_id, p_state, max_hits=config.max_hits)
        p_text, _ = render_proposal(
            p_prop, elements_by_id, teams_by_id, p_state, p_plan, dry_run=True, preview_only=True
        )
        tg.send_text(p_text)

    if not should_run_approval:
        return 0

    proposal = build_proposal(
        my_team,
        bootstrap,
        fixtures,
        event_id,
        max_hits=config.max_hits,
        active_chip=chip_plan.get(str(event_id)) or None,
        gw_overrides=overrides.get(str(event_id)),
    )

    outcome, plan = run_approval_loop(
        tg, config, proposal, my_team, elements_by_id, teams_by_id, initial_offset=tg_offset
    )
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
            tg.send_text(f"🚨 <b>GW{event_id} transfer POST failed:</b> <code>{html.escape(str(exc))}</code>\nCheck FPL app.")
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
                f"Error: <code>{html.escape(str(exc))}</code>\nOpen the FPL app to set your XI/captain."
            )
            return 1

    label = "DRY RUN completed (nothing posted)" if config.dry_run else "Changes committed"
    chip_line = f" | Chip: <b>{html.escape(plan.chip)}</b>" if plan.chip else ""
    tg.send_text(
        f"✅ <b>GW{event_id} — {label}</b>\n"
        f"Transfers: <b>{len(plan.transfers)}</b> | Lineup saved: <b>{plan.should_save_team}</b> | Hits: <b>-{plan.hit_points}</b>{chip_line}"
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
