from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass

import requests

from .config import Config


class FPLAuthError(RuntimeError):
    pass


@dataclass(frozen=True)
class TokenResult:
    access_token: str
    refresh_token: str | None
    expires_in: int | None


def refresh_access_token(config: Config) -> TokenResult:
    if not config.refresh_token:
        raise FPLAuthError("FPL_REFRESH_TOKEN is empty.")
    if not config.oidc_token_url or not config.oidc_client_id:
        raise FPLAuthError("FPL_OIDC_TOKEN_URL and FPL_OIDC_CLIENT_ID must be set.")
    payload = {
        "grant_type": "refresh_token",
        "refresh_token": config.refresh_token,
        "client_id": config.oidc_client_id,
    }
    resp = requests.post(
        config.oidc_token_url,
        data=payload,
        headers={"Accept": "application/json"},
        timeout=config.request_timeout_s,
    )
    if not resp.ok:
        snippet = resp.text[:250].replace("\n", " ")
        raise FPLAuthError(f"OIDC refresh failed ({resp.status_code}): {snippet}")
    data = resp.json()
    access_token = data.get("access_token")
    if not access_token:
        raise FPLAuthError("OIDC token endpoint response omitted access_token.")
    return TokenResult(
        access_token=access_token,
        refresh_token=data.get("refresh_token"),
        expires_in=data.get("expires_in"),
    )


def rotate_github_secret(secret_name: str, new_value: str, config: Config) -> tuple[bool, str]:
    if not (config.gh_admin_token and config.github_repository):
        return False, "GH_ADMIN_TOKEN or GITHUB_REPOSITORY not set; secret rotation skipped."
    if shutil.which("gh") is None:
        return False, "gh CLI not found in PATH; secret rotation skipped."
    env = {**os.environ, "GH_TOKEN": config.gh_admin_token}
    proc = subprocess.run(
        ["gh", "secret", "set", secret_name, "--repo", config.github_repository],
        input=new_value,
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        return False, f"gh secret set failed: {proc.stderr.strip()[:200]}"
    return True, f"Rotated GitHub secret {secret_name}."


def set_github_variable(var_name: str, value: str, config: Config) -> tuple[bool, str]:
    if not (config.gh_admin_token and config.github_repository):
        return False, "GH_ADMIN_TOKEN or GITHUB_REPOSITORY not set; variable update skipped."
    if shutil.which("gh") is None:
        return False, "gh CLI not found in PATH; variable update skipped."
    env = {**os.environ, "GH_TOKEN": config.gh_admin_token}
    proc = subprocess.run(
        ["gh", "variable", "set", var_name, "--repo", config.github_repository, "--body", value],
        text=True,
        capture_output=True,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        return False, f"gh variable set failed: {proc.stderr.strip()[:200]}"
    return True, f"Updated GitHub variable {var_name}={value}."
