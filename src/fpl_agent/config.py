from __future__ import annotations

import os
from dataclasses import dataclass
from dotenv import load_dotenv

load_dotenv()


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    team_id: int
    access_token: str = ""
    refresh_token: str = ""
    oidc_token_url: str = "https://account.premierleague.com/as/token"
    oidc_client_id: str = "1f243d70-a140-4035-8c41-341f5af5aa12"
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""
    telegram_poll_minutes: int = 60
    gh_admin_token: str = ""
    github_repository: str = ""
    last_handled_gw: int = 0
    deadline_window_hours: float = 5.0
    max_hits: int = 0
    dry_run: bool = True
    request_timeout_s: int = 30
    request_delay_s: float = 1.0
    base_url: str = "https://fantasy.premierleague.com/api"

    @classmethod
    def from_env(cls) -> Config:
        raw_team_id = os.getenv("FPL_TEAM_ID", "").strip()
        if not raw_team_id.isdigit():
            raise ValueError("FPL_TEAM_ID must be set to your numeric FPL entry ID.")
        raw_last_gw = os.getenv("FPL_LAST_HANDLED_GW", "0").strip()
        last_gw = int(raw_last_gw) if raw_last_gw.isdigit() else 0
        return cls(
            team_id=int(raw_team_id),
            access_token=os.getenv("FPL_ACCESS_TOKEN", "").strip(),
            refresh_token=os.getenv("FPL_REFRESH_TOKEN", "").strip(),
            oidc_token_url=os.getenv("FPL_OIDC_TOKEN_URL", "https://account.premierleague.com/as/token").strip(),
            oidc_client_id=os.getenv("FPL_OIDC_CLIENT_ID", "1f243d70-a140-4035-8c41-341f5af5aa12").strip(),
            telegram_bot_token=os.getenv("TELEGRAM_BOT_TOKEN", "").strip(),
            telegram_chat_id=os.getenv("TELEGRAM_CHAT_ID", "").strip(),
            telegram_poll_minutes=int(os.getenv("TELEGRAM_POLL_MINUTES", "60") or "60"),
            gh_admin_token=os.getenv("GH_ADMIN_TOKEN", "").strip(),
            github_repository=os.getenv("GITHUB_REPOSITORY", "").strip(),
            last_handled_gw=last_gw,
            deadline_window_hours=float(os.getenv("FPL_DEADLINE_WINDOW_HOURS", "5.0") or "5.0"),
            max_hits=int(os.getenv("FPL_MAX_HITS", "0") or "0"),
            dry_run=_parse_bool(os.getenv("FPL_DRY_RUN"), default=True),
        )
