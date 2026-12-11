"""Shared utilities for volume parsing, sorting, text normalization, and settings."""

import re
import unicodedata
from typing import Optional

from sqlalchemy.orm import Session

from app.models import AppSetting

ROMAN_NUMERALS = {
    "I": 1, "II": 2, "III": 3, "IV": 4, "V": 5, "VI": 6, "VII": 7, "VIII": 8,
    "IX": 9, "X": 10, "XI": 11, "XII": 12, "XIII": 13, "XIV": 14, "XV": 15,
    "XVI": 16, "XVII": 17, "XVIII": 18, "XIX": 19, "XX": 20, "XXI": 21,
    "XXII": 22, "XXIII": 23, "XXIV": 24, "XXV": 25, "XXX": 30,
}

_INVALID_FS_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def slugify(text: str) -> str:
    norm = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", norm.lower()).strip("-")
    return slug or "series"


def sort_title(text: str) -> str:
    cleaned = text.strip()
    for prefix in ("The ", "A ", "An ", "De ", "Het "):
        if cleaned.lower().startswith(prefix.lower()):
            cleaned = cleaned[len(prefix):]
            break
    return cleaned.lower()


def normalize_text(text: str) -> str:
    """Lowercase, ASCII-folded, punctuation-stripped string for fuzzy matching."""
    norm = unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode("ascii")
    norm = norm.lower()
    norm = norm.replace("&", " and ")
    norm = re.sub(r"[^a-z0-9]+", " ", norm)
    return re.sub(r"\s+", " ", norm).strip()


def sanitize_filename(name: str, replacement: str = "_") -> str:
    cleaned = _INVALID_FS_CHARS.sub(replacement, (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(". ")
    return cleaned or "Unknown"


def extract_year(text: str) -> Optional[int]:
    """Extract a plausible music release year (1960-2035) from a date or title."""
    if not text:
        return None
    matches = re.findall(r"\b(19[6-9]\d|20[0-3]\d)\b", str(text))
    if matches:
        return int(matches[0])
    return None


def parse_volume_number(
    explicit_number: str = "",
    title: str = "",
    series_title: str = "",
    year: Optional[int] = None,
) -> tuple[str, float]:
    """
    Determine a canonical display volume number and numeric sort order.
    Handles: '044', 'Vol. 12', 'Volume 7', 'Part 3', '2024', 'II', '01.5', etc.
    """
    candidates = []
    if explicit_number and explicit_number.strip():
        candidates.append(explicit_number.strip())

    # Strip leading folder-year prefixes like "2012 - ...", "(2012) - ...", "[2012] ..."
    # ONLY when followed by actual album text, so "2012 - Platipus - Archive 2" yields Vol "02" (not "2012"),
    # while annual series like "2024 - A State of Trance 2024" or "2024 - A State of Trance" still resolve to "2024".
    remainder = (title or "").strip()
    leading_year_match = re.match(
        r"^\s*[\(\[]?(19[6-9]\d|20[0-3]\d)[\)\]]?\s*(?:[\-\–\—\.\)]+\s*|\s+)(?=\S)",
        remainder,
    )
    if leading_year_match:
        if year is None:
            year = int(leading_year_match.group(1))
        remainder = remainder[leading_year_match.end():].strip()

    # Strip the series phrase ANYWHERE in title (incl. extended suffix like "20 Years of Anjuna(beats)"
    # and flexible punctuation like "Platipus - Archive" vs "Platipus Archive" vs "Platipus: Archive")
    # so numbers inside the series name itself (e.g. "20" in "20 Years of Anjunabeats") are never mistaken for Vol #!
    if series_title and remainder:
        series_words = [w for w in re.split(r"[^a-zA-Z0-9]+", series_title.strip()) if w]
        if series_words:
            flex_series = r"[\s:\-–—_&/,\.]+".join(re.escape(w) for w in series_words)
            remainder = re.sub(
                rf"\b{flex_series}[a-zA-Z]*\b\s*[:\-–—]?\s*",
                " ",
                remainder,
                flags=re.IGNORECASE,
            ).strip()
        # Also remove any standalone numbers that belong to the series title itself (e.g. "20", "25", "100")
        series_nums = set(re.findall(r"\b(\d+)\b", series_title))
        for snum in series_nums:
            remainder = re.sub(rf"\b{re.escape(snum)}\b(?=\s+(?:years?|yrs?|%))", " ", remainder, flags=re.IGNORECASE).strip()

    # Strip bracketed/parenthesized release years like "(2012)" or "[2012]" from remainder
    if remainder:
        paren_yr = re.search(r"[\(\[]\s*(19[6-9]\d|20[0-3]\d)\s*[\)\]]", remainder)
        if paren_yr and year is None:
            year = int(paren_yr.group(1))
        stripped_paren = re.sub(r"[\(\[]\s*(?:19[6-9]\d|20[0-3]\d)\s*[\)\]]", " ", remainder).strip()
        if stripped_paren:
            remainder = stripped_paren

    if remainder:
        # Look for explicit volume markers first: Vol. 15, Volume 07, Volume IV, #44, Pt. 2, Episode 500
        vol_match = re.search(
            r"(?:vol(?:ume)?s?\.?|no\.?|#|pt\.?|part|chapter|edition|series|ep(?:isode)?\.?)\s*(\d+(?:\.\d+)?|[IVX]+)\b",
            remainder,
            flags=re.IGNORECASE,
        )
        if vol_match:
            candidates.append(vol_match.group(1))
        else:
            # Leading number like "044: Antwerp" or "7: Asia" or "2024"
            lead_match = re.match(r"^0*(\d+(?:\.\d+)?)\b", remainder)
            if lead_match:
                candidates.append(lead_match.group(0))
            else:
                # Roman numeral right at the start of remainder
                roman_match = re.match(r"^([IVX]+)\b", remainder)
                if roman_match and roman_match.group(1) in ROMAN_NUMERALS:
                    candidates.append(roman_match.group(1))
                else:
                    # Prefer a non-year standalone number (e.g. 2, 044, 5003) over a 4-digit year;
                    # fall back to a year only for annual series like "ASOT 2024".
                    all_nums = re.findall(r"\b(\d{1,4}(?:\.\d+)?)\b", remainder)
                    if all_nums:
                        non_years = [
                            n for n in all_nums
                            if not (n.isdigit() and 1960 <= int(n) <= 2035)
                        ]
                        candidates.append(non_years[0] if non_years else all_nums[0])

    for raw in candidates:
        cleaned = raw.strip().lstrip("#")
        upper = cleaned.upper()
        if upper in ROMAN_NUMERALS:
            val = float(ROMAN_NUMERALS[upper])
            return f"{int(val):02d}", val

        num_match = re.search(r"(\d+(?:\.\d+)?)", cleaned)
        if num_match:
            num_str = num_match.group(1)
            val = float(num_str)
            if "." in num_str:
                return num_str, val
            int_val = int(val)
            if int_val >= 1900:
                return str(int_val), val
            if int_val < 100:
                return f"{int_val:02d}", val
            return str(int_val), val

    if year:
        return str(year), float(year)

    return "", 999999.0


def get_settings_map(db: Session) -> dict[str, str]:
    rows = db.query(AppSetting).all()
    return {r.key: r.value for r in rows}


def get_setting(db: Session, key: str, default: str = "") -> str:
    row = db.query(AppSetting).filter(AppSetting.key == key).first()
    return row.value if row is not None else default


def set_setting(db: Session, key: str, value: str) -> None:
    row = db.query(AppSetting).filter(AppSetting.key == key).first()
    if row is None:
        db.add(AppSetting(key=key, value=value))
    else:
        row.value = value
