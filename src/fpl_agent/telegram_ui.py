from __future__ import annotations

import html
import time
from typing import Any

import requests

from .config import Config
from .planner import Proposal, ResolvedPlan, resolve_selection


class TelegramError(RuntimeError):
    pass


class TelegramClient:
    def __init__(self, config: Config) -> None:
        if not (config.telegram_bot_token and config.telegram_chat_id):
            raise TelegramError("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set.")
        self.chat_id = str(config.telegram_chat_id).strip()
        self.base = f"https://api.telegram.org/bot{config.telegram_bot_token}"
        self.timeout_s = config.request_timeout_s

    def _call(self, method: str, payload: dict[str, Any], *, timeout: int | None = None) -> dict[str, Any]:
        last_exc: Exception | None = None
        resp: requests.Response | None = None
        for attempt in range(3):
            try:
                resp = requests.post(
                    f"{self.base}/{method}",
                    json=payload,
                    timeout=timeout or self.timeout_s,
                )
                break
            except requests.exceptions.ConnectionError as exc:
                last_exc = exc
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
        if resp is None:
            raise TelegramError(f"Telegram {method} failed: {last_exc}")

        data = resp.json()
        if not data.get("ok"):
            desc = str(data.get("description", ""))
            if method == "editMessageText" and "message is not modified" in desc.lower():
                return data
            raise TelegramError(f"Telegram {method} failed: {desc}")
        return data

    def send_text(self, text: str, reply_markup: dict[str, Any] | None = None) -> int:
        payload: dict[str, Any] = {
            "chat_id": self.chat_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if reply_markup:
            payload["reply_markup"] = reply_markup
        return int(self._call("sendMessage", payload)["result"]["message_id"])

    def edit_text(self, message_id: int, text: str, reply_markup: dict[str, Any] | None = None) -> None:
        payload: dict[str, Any] = {
            "chat_id": self.chat_id,
            "message_id": message_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": True,
        }
        if reply_markup is not None:
            payload["reply_markup"] = reply_markup
        self._call("editMessageText", payload)

    def answer_callback(self, callback_query_id: str, text: str = "", show_alert: bool = False) -> None:
        self._call(
            "answerCallbackQuery",
            {"callback_query_id": callback_query_id, "text": text, "show_alert": show_alert},
        )

    def fetch_pending_messages(self) -> tuple[list[str], int]:
        results = self._call(
            "getUpdates",
            {"timeout": 0, "limit": 100, "allowed_updates": ["message", "callback_query"]},
        ).get("result", [])
        messages: list[str] = []
        next_offset = 0
        for upd in results:
            next_offset = max(next_offset, int(upd["update_id"]) + 1)
            msg = upd.get("message")
            if not msg:
                continue
            sender = str(msg.get("chat", {}).get("id", ""))
            if sender == self.chat_id and isinstance(msg.get("text"), str):
                messages.append(msg["text"])
        return messages, next_offset

    def ack_updates(self, next_offset: int) -> None:
        if next_offset > 0:
            self._call(
                "getUpdates",
                {"offset": next_offset, "timeout": 0, "allowed_updates": ["message", "callback_query"]},
            )

    def poll_updates(self, offset: int, wait_s: int = 25) -> list[dict[str, Any]]:
        data = self._call(
            "getUpdates",
            {"offset": offset, "timeout": wait_s, "allowed_updates": ["callback_query"]},
            timeout=wait_s + 10,
        )
        return data.get("result", [])


def render_proposal(
    proposal: Proposal,
    elements_by_id: dict[int, dict[str, Any]],
    teams_by_id: dict[int, str],
    state: dict[str, Any],
    plan: ResolvedPlan,
    *,
    dry_run: bool,
    preview_only: bool = False,
) -> tuple[str, dict[str, Any] | None]:
    if preview_only:
        mode_badge = " [PREVIEW]"
    elif dry_run:
        mode_badge = " [DRY RUN]"
    else:
        mode_badge = ""

    lines = [
        f"<b>FPL Agent — GW{proposal.event_id}{html.escape(mode_badge)}</b>",
        f"Free transfers: <b>{proposal.free_transfers}</b> | Bank: <b>£{proposal.bank_tenths / 10:.1f}m</b>",
    ]
    if plan.chip:
        lines.append(f"Chip: <b>{html.escape(plan.chip)}</b>")
    lines.append("")

    if proposal.transfers:
        lines.append(f"<b>Proposed Transfers ({len(proposal.transfers)}):</b>")
        for idx, mv in enumerate(proposal.transfers):
            mark = "✅" if state["transfers"][idx] else "❌"
            p_out, p_in = elements_by_id[mv.element_out], elements_by_id[mv.element_in]
            out_lbl = html.escape(f"{p_out['web_name']} ({teams_by_id[p_out['team']]})")
            in_lbl = html.escape(f"{p_in['web_name']} ({teams_by_id[p_in['team']]})")
            lines.append(
                f"{mark} T{idx + 1}: {out_lbl} → {in_lbl} "
                f"(£{mv.selling_price/10:.1f}m → £{mv.purchase_price/10:.1f}m) — {html.escape(mv.reason)}"
            )
    else:
        lines.append("<b>Transfers:</b> Roll free transfer (no upgrades cleared threshold).")

    lines.append("")
    if plan.valid:
        ordered = sorted(plan.final_picks, key=lambda x: x["position"])
        xi, bench = [p for p in ordered if p["position"] <= 11], [p for p in ordered if p["position"] > 11]
        cap = next(p for p in xi if p["is_captain"])
        vc = next(p for p in xi if p["is_vice_captain"])
        lines.append(
            f"<b>Status:</b> ✅ Valid | Hits: <b>-{plan.hit_points}</b> | Bank after: <b>£{plan.remaining_bank_tenths / 10:.1f}m</b>"
        )
        lines.append(
            f"<b>Lineup:</b> {'✅ On' if state['lineup'] else 'Keep current'} | "
            f"<b>C/VC:</b> {html.escape(elements_by_id[cap['element']]['web_name'])} (C), "
            f"{html.escape(elements_by_id[vc['element']]['web_name'])} (VC)"
        )
        lines.append(f"<b>XI:</b> {', '.join(html.escape(elements_by_id[p['element']]['web_name']) for p in xi)}")
        lines.append(f"<b>Bench:</b> {', '.join(html.escape(elements_by_id[p['element']]['web_name']) for p in bench)}")
    else:
        lines.append(f"<b>Status:</b> ⚠️ <b>Invalid selection:</b> {html.escape('; '.join(plan.errors))}")

    for note in list(proposal.notes) + list(plan.notes):
        lines.append(f"\nℹ️ {html.escape(note)}")

    text = "\n".join(lines)
    if preview_only:
        return text, None

    keyboard: list[list[dict[str, str]]] = [
        [
            {
                "text": (
                    f"{'✅' if state['transfers'][i] else '❌'} T{i + 1}: "
                    f"{elements_by_id[mv.element_out]['web_name']} → {elements_by_id[mv.element_in]['web_name']}"
                ),
                "callback_data": f"tg:t:{i}",
            }
        ]
        for i, mv in enumerate(proposal.transfers)
    ]
    keyboard.append(
        [
            {"text": f"{'✅' if state['lineup'] else '❌'} Lineup & Bench", "callback_data": "tg:lineup"},
            {"text": f"{'✅' if state['captain'] else '❌'} C / VC", "callback_data": "tg:captain"},
        ]
    )
    if proposal.suggested_chip:
        keyboard.append(
            [{"text": f"{'✅' if state['chip'] else '❌'} Chip: {proposal.suggested_chip}", "callback_data": "tg:chip"}]
        )
    keyboard.append(
        [
            {"text": "🧪 Test Commit (Dry Run)" if dry_run else "🚀 Commit Selected", "callback_data": "tg:commit"},
            {"text": "🛑 Skip GW", "callback_data": "tg:skip"},
        ]
    )
    return text, {"inline_keyboard": keyboard}


def run_approval_loop(
    tg: TelegramClient,
    config: Config,
    proposal: Proposal,
    my_team: dict[str, Any],
    elements_by_id: dict[int, dict[str, Any]],
    teams_by_id: dict[int, str],
    *,
    initial_offset: int = 0,
) -> tuple[str, ResolvedPlan | None]:
    state: dict[str, Any] = {
        "transfers": [True] * len(proposal.transfers),
        "lineup": True,
        "captain": True,
        "chip": bool(proposal.suggested_chip),
    }
    offset = initial_offset
    plan = resolve_selection(proposal, my_team, elements_by_id, state, max_hits=config.max_hits)
    text, markup = render_proposal(proposal, elements_by_id, teams_by_id, state, plan, dry_run=config.dry_run)
    msg_id = tg.send_text(text, reply_markup=markup)

    deadline = time.monotonic() + max(1, config.telegram_poll_minutes) * 60
    while time.monotonic() < deadline:
        wait_s = min(25, max(1, int(deadline - time.monotonic())))
        try:
            updates = tg.poll_updates(offset, wait_s=wait_s)
        except requests.RequestException:
            time.sleep(3)
            continue
        for upd in updates:
            offset = upd["update_id"] + 1
            cb = upd.get("callback_query")
            if not cb:
                continue
            if str(cb.get("from", {}).get("id", "")) != tg.chat_id or cb.get("message", {}).get("message_id") != msg_id:
                tg.answer_callback(cb["id"], "Ignored.")
                continue
            action = cb.get("data", "")
            if action.startswith("tg:t:"):
                idx = int(action.split(":")[-1])
                if 0 <= idx < len(state["transfers"]):
                    state["transfers"][idx] = not state["transfers"][idx]
                tg.answer_callback(cb["id"], f"T{idx + 1} updated.")
            elif action == "tg:lineup":
                state["lineup"] = not state["lineup"]
                tg.answer_callback(cb["id"], "Lineup toggle updated.")
            elif action == "tg:captain":
                state["captain"] = not state["captain"]
                tg.answer_callback(cb["id"], "Captaincy toggle updated.")
            elif action == "tg:chip":
                state["chip"] = not state["chip"]
                tg.answer_callback(cb["id"], "Chip toggle updated.")
            elif action == "tg:skip":
                tg.answer_callback(cb["id"], "Skipping this Gameweek.")
                tg.edit_text(
                    msg_id,
                    f"<b>FPL Agent — GW{proposal.event_id}</b>\n🛑 Skipped. No changes made.",
                    reply_markup={"inline_keyboard": []},
                )
                return "skip", None
            elif action == "tg:commit":
                plan = resolve_selection(proposal, my_team, elements_by_id, state, max_hits=config.max_hits)
                if not plan.valid:
                    tg.answer_callback(cb["id"], f"Blocked: {plan.errors[0]}"[:190], show_alert=True)
                elif not plan.transfers and not plan.should_save_team:
                    tg.answer_callback(cb["id"], "Nothing selected. Tap Skip GW instead.", show_alert=True)
                else:
                    tg.answer_callback(cb["id"], "Committing selected changes...")
                    tg.edit_text(msg_id, text + "\n\n⏳ <i>Processing commit...</i>", reply_markup={"inline_keyboard": []})
                    return "commit", plan
                continue
            else:
                tg.answer_callback(cb["id"])
                continue
            plan = resolve_selection(proposal, my_team, elements_by_id, state, max_hits=config.max_hits)
            text, markup = render_proposal(proposal, elements_by_id, teams_by_id, state, plan, dry_run=config.dry_run)
            tg.edit_text(msg_id, text, reply_markup=markup)

    tg.edit_text(
        msg_id,
        f"<b>FPL Agent — GW{proposal.event_id}</b>\n⏰ Timed out — will retry next hour if still before deadline.",
        reply_markup={"inline_keyboard": []},
    )
    return "timeout", None
