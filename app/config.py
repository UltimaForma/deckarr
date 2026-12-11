"""Application configuration loaded from environment variables and defaults."""

from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


class AppConfig(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="COMPILARR_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    host: str = "0.0.0.0"
    port: int = 8687
    config_dir: Path = Path("./config")
    music_dir: Path = Path("./music")
    downloads_dir: Path = Path("./downloads")
    log_level: str = "INFO"
    api_key: str = ""
    musicbrainz_user_agent: str = "Compilarr/1.0.0 (https://github.com/compilarr/compilarr)"
    discogs_token: str = ""

    @property
    def database_path(self) -> Path:
        return self.config_dir / "compilarr.db"

    @property
    def database_url(self) -> str:
        return f"sqlite:///{self.database_path.as_posix()}"


config = AppConfig()
