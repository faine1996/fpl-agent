from __future__ import annotations

import base64
import json
import time
from datetime import datetime, timezone
from typing import Any

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from .config import Config


def to_float(value: Any, default: float = 0.0) -> float:
    if value is None or value == "":
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def parse_nullable_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    return int(value)


def normalize_bearer_token(raw_token: str) -> str:
    token = raw_token.strip()
    if token.lower().startswith("bearer "):
        token = token[7:].strip()
    return token


def inspect_token_expiry(raw_token: str) -> dict[str, Any]:
    token = normalize_bearer_token(raw_token)
    if not token:
        return {"configured": False, "status": "missing"}
    parts = token.split(".")
    if len(parts) != 3:
        return {"configured": True, "status": "opaque_or_non_jwt"}
    try:
        payload_b64 = parts[1] + "=" * (-len(parts[1]) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64).decode("utf-8"))
        exp = payload.get("exp")
        if exp is None:
            return {"configured": True, "status": "no_exp_claim"}
        expires_at = datetime.fromtimestamp(float(exp), tz=timezone.utc)
        minutes_left = (expires_at - datetime.now(timezone.utc)).total_seconds() / 60.0
        return {
            "configured": True,
            "status": "valid" if minutes_left > 0 else "expired",
            "expires_at_utc": expires_at.isoformat(),
            "minutes_left": round(minutes_left, 1),
        }
    except Exception:
        return {"configured": True, "status": "unparseable_jwt"}


class FPLClientError(RuntimeError):
    pass


class FPLClient:
    def __init__(self, config: Config) -> None:
        self.config = config
        self._base_url = config.base_url.rstrip("/")
        self._bootstrap_cache: dict[str, Any] | None = None
        self._last_request_ts = 0.0
        self.session = requests.Session()
        self.session.headers.update({"Accept": "application/json", "User-Agent": "fpl-personal-agent/0.1"})
        retry = Retry(
            total=4,
            backoff_factor=1.5,
            status_forcelist=[429, 500, 502, 503, 504],
            allowed_methods=["GET"],
            raise_on_status=False,
        )
        self.session.mount("https://", HTTPAdapter(max_retries=retry))

    def _pace(self) -> None:
        wait = self.config.request_delay_s - (time.monotonic() - self._last_request_ts)
        if wait > 0:
            time.sleep(wait)
        self._last_request_ts = time.monotonic()

    def _auth_headers(self) -> dict[str, str]:
        token = normalize_bearer_token(self.config.access_token)
        if not token:
            raise FPLClientError("FPL_ACCESS_TOKEN is empty.")
        return {"X-Api-Authorization": f"Bearer {token}"}

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json_body: dict[str, Any] | None = None,
        auth: bool = False,
    ) -> dict[str, Any] | list[Any]:
        clean_path = f"/{path.strip('/')}/"
        url = f"{self._base_url}{clean_path}"
        headers = self._auth_headers() if auth else None
        self._pace()
        resp = self.session.request(
            method=method,
            url=url,
            params=params,
            json=json_body,
            headers=headers,
            timeout=self.config.request_timeout_s,
        )
        if resp.status_code in (401, 403):
            raise FPLClientError(f"Auth rejected ({resp.status_code}) on {clean_path}.")
        if not resp.ok:
            snippet = resp.text[:300].replace("\n", " ")
            raise FPLClientError(f"HTTP {resp.status_code} on {clean_path}: {snippet}")
        return resp.json()

    def get_bootstrap_static(self, force_refresh: bool = False) -> dict[str, Any]:
        if self._bootstrap_cache is None or force_refresh:
            data = self._request("GET", "bootstrap-static")
            if not isinstance(data, dict) or "elements" not in data or "events" not in data:
                raise FPLClientError("Unexpected bootstrap-static JSON shape.")
            self._bootstrap_cache = data
        return self._bootstrap_cache

    def get_next_event(self, force_refresh: bool = False) -> dict[str, Any]:
        events = self.get_bootstrap_static(force_refresh=force_refresh)["events"]
        for ev in events:
            if ev.get("is_next"):
                return ev
        for ev in events:
            if not ev.get("finished"):
                return ev
        raise FPLClientError("No upcoming Gameweek found in bootstrap-static.")

    def get_fixtures(self, event_id: int | None = None) -> list[dict[str, Any]]:
        params = {"event": event_id} if event_id is not None else None
        data = self._request("GET", "fixtures", params=params)
        if not isinstance(data, list):
            raise FPLClientError("Unexpected fixtures JSON shape.")
        return data

    def get_my_team(self) -> dict[str, Any]:
        data = self._request("GET", f"my-team/{self.config.team_id}", auth=True)
        if not isinstance(data, dict) or "picks" not in data:
            raise FPLClientError("Unexpected my-team JSON shape.")
        return data

    def save_team(
        self,
        picks: list[dict[str, Any]],
        *,
        chip: str | None = None,
        dry_run: bool | None = None,
    ) -> dict[str, Any]:
        use_dry_run = self.config.dry_run if dry_run is None else dry_run
        payload = {"chip": chip, "picks": picks}
        if use_dry_run:
            return {"dry_run": True, "endpoint": f"my-team/{self.config.team_id}/", "payload": payload}
        resp = self._request("POST", f"my-team/{self.config.team_id}", json_body=payload, auth=True)
        return {"dry_run": False, "response": resp}

    def make_transfers(
        self,
        transfers: list[dict[str, int]],
        event_id: int,
        *,
        chip: str | None = None,
        dry_run: bool | None = None,
    ) -> dict[str, Any]:
        use_dry_run = self.config.dry_run if dry_run is None else dry_run
        payload = {
            "chip": chip,
            "confirmed": True,
            "entry": self.config.team_id,
            "event": event_id,
            "transfers": transfers,
        }
        if use_dry_run:
            return {"dry_run": True, "endpoint": "transfers/", "payload": payload}
        resp = self._request("POST", "transfers", json_body=payload, auth=True)
        return {"dry_run": False, "response": resp}
