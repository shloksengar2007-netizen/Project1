"""Configuration, read from environment variables (and an optional local .env)."""
import os
from dataclasses import dataclass

from dotenv import load_dotenv

# Real environment variables always win over values in .env.
load_dotenv(override=False)

_PLACEHOLDER_KEYS = {"your_openai_api_key", "changeme", ""}


@dataclass(frozen=True)
class Settings:
    openai_api_key: str | None
    default_model: str
    provider_timeout: float


def get_settings() -> Settings:
    """Read settings at call time so changes to the environment are respected."""
    key = (os.getenv("OPENAI_API_KEY") or "").strip()
    return Settings(
        openai_api_key=None if key in _PLACEHOLDER_KEYS else key,
        default_model=(os.getenv("DEFAULT_MODEL") or "gpt-4o-mini").strip(),
        provider_timeout=float(os.getenv("PROVIDER_TIMEOUT_SECONDS", "60")),
    )
