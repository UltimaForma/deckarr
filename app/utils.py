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


_EDITION_BRACKET_STRIP_RE = re.compile(
    r"[\(\[\{]\s*(?:un[\s\-]*mixed|mixed|continuous\s+mix|dj\s+mix|dj\s+edition|extended\s+(?:mixes|versions?|edition)|full[\s\-]*length|deluxe|special\s+edition|flac|mp3|320|cd\d*|2cd|3cd|web|\d{4})[^\)\]\}]*[\)\]\}]",
    re.IGNORECASE,
)
_VOLUME_MARKER_PREFIX_RE = re.compile(
    r"^(?:vol(?:ume)?s?\.?|no\.?|#|pt\.?|part|chapter|edition|series|ep(?:isode)?\.?|disc|cd)\s*",
    re.IGNORECASE,
)
_NUMBER_WORDS = {
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
    "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen",
    "eighteen", "nineteen", "twenty",
}
_SPINOFF_PREFIX_WORDS = {
    "best", "greatest", "anthology", "classics", "history", "tribute", "united",
    "colours", "colors", "sound", "sounds", "world", "essentials", "essential",
    "sampler", "promo", "years", "decade", "mixed", "unmixed", "club", "future",
}
_SPINOFF_SUFFIX_WORDS = {
    "explorations", "yearbook", "ibiza", "sampler", "catalogue", "catalog",
    "reflections", "essential", "essentials", "best", "greatest", "anthology",
    "pack", "dj", "limited", "promo", "progressive", "worldwide", "radio",
    "live", "tour", "sessions", "revisited", "remixed", "classics", "chill",
    "ambient", "unplugged", "acoustic", "collection", "archive", "archives",
    "year", "yearmix", "megamix", "minimix", "presents", "special", "bonus",
    "goa", "rio", "hundred", "thousand",
}


def title_belongs_to_series(candidate_title: str, series_title: str) -> bool:
    """
    Strict-but-accurate check whether a Discogs/MusicBrainz compilation title genuinely
    belongs to `series_title`, rejecting label samplers and spin-off sub-series:
      - 'Anjunadeep 16' -> True for 'Anjunadeep'
      - 'Anjunadeep Explorations 22' -> False for 'Anjunadeep' (sub-series word before volume #)
      - 'Anjunadeep The Yearbook 2009' -> False for 'Anjunadeep'
      - 'Anjunadeep in Ibiza: 2010' -> False for 'Anjunadeep'
      - 'Anjunabeats & Anjunadeep Limited Edition DJ Pack' -> False for 'Anjunadeep'
      - 'United Colours Of Anjunabeats' -> False for 'Anjunabeats'
      - '20 Years Of Anjunabeats' -> False for 'Anjunabeats' (True for '20 Years of Anjuna')
      - 'Anjunabeats Volume 12' -> True for 'Anjunabeats' or 'Anjunabeats Volume'
      - 'In Search of Sunrise 7: Asia' -> True for 'In Search of Sunrise'
      - 'A State of Trance Year Mix 2024' -> False for 'A State of Trance' (True for 'A State of Trance Year Mix')
    """
    if not candidate_title or not series_title:
        return True

    clean_cand = _EDITION_BRACKET_STRIP_RE.sub(" ", candidate_title).strip()
    norm_cand = normalize_text(clean_cand)
    norm_series = normalize_text(series_title)
    if not norm_cand or not norm_series:
        return True

    series_words = norm_series.split()
    series_word_set = set(series_words)

    # 1) Defining numbers in series_title (e.g. "20" in "20 Years of Anjuna") must exist in candidate
    series_nums = [w for w in series_words if w.isdigit()]
    if series_nums:
        cand_nums = set(re.findall(r"\b\d+\b", norm_cand))
        if not all(sn in cand_nums for sn in series_nums):
            return False

    # 2) Locate series phrase in normalized candidate
    # Allow suffix extension on last word ONLY for multi-word series (e.g. "20 years of anjuna" -> "20 years of anjunabeats")
    if len(series_words) >= 2:
        pat = re.compile(rf"\b{re.escape(norm_series)}[a-z]*\b")
    else:
        pat = re.compile(rf"\b{re.escape(norm_series)}\b")

    m = pat.search(norm_cand)
    if not m:
        # Fallback: series words all appear in order? (e.g. "Platipus: Archive" vs "Platipus Archive" already normalized!)
        # If series ends with "volume" / "vol", allow matching the base name + number too
        if len(series_words) >= 2 and series_words[-1] in ("vol", "volume"):
            base_s = " ".join(series_words[:-1])
            m = re.search(rf"\b{re.escape(base_s)}\b", norm_cand)
        if not m:
            return False

    prefix = norm_cand[:m.start()].strip()
    suffix = norm_cand[m.end():].strip()

    # 3) Validate prefix (text BEFORE series name)
    if prefix:
        pref_words = prefix.split()
        # Allow artist-fronted series like "Above & Beyond Presents Anjunabeats Volume 10"
        # or "Andrew Bayer Presents 20 Years of Anjunabeats"
        is_presents_prefix = pref_words[-1] in ("presents", "present", "pres", "by", "mixed", "compiled")
        # Allow harmless leading articles or VA
        is_trivial_prefix = set(pref_words) <= {"the", "a", "an", "va", "various", "artists"}
        # Reject joint label releases like "Anjunabeats and Anjunadeep ..."
        if pref_words[-1] == "and" and not is_presents_prefix:
            return False
        if not is_presents_prefix and not is_trivial_prefix:
            # Reject prefixes containing spin-off / compilation / anniversary words ("20 years of", "united colours of", "best of")
            if (set(pref_words) & _SPINOFF_PREFIX_WORDS) or any(w.isdigit() for w in pref_words):
                return False
            # For single-word label-like series ("Anjunadeep", "Anjunabeats"), any non-presents prefix is a different album!
            if len(series_words) == 1:
                return False

    # 4) If series itself already has defining numbers (e.g. "20 Years of Anjuna"), artist-named editions don't need another volume #
    if series_nums:
        return True

    # 5) Validate suffix (text AFTER series name)
    if not suffix:
        return True

    # Strip optional volume marker ("vol", "volume", "part", "no", "episode")
    after_marker = _VOLUME_MARKER_PREFIX_RE.sub("", suffix).strip()
    if not after_marker:
        return False

    toks = after_marker.split()
    first_tok = toks[0]

    # Reject explicit spin-off / sampler words right after the series name when not part of series_title
    first_raw_tok = suffix.split()[0]
    if first_raw_tok in _SPINOFF_SUFFIX_WORDS and first_raw_tok not in series_word_set:
        return False

    # Check if the volume starts cleanly with a number, Roman numeral, or number word ("One".."Twenty")
    if first_tok.isdigit():
        # Guard against joint promo packs like "Anjunabeats 100 + From Goa To Rio"
        if len(toks) > 1 and any(w in ("goa", "sampler", "pack", "catalogue", "catalog") for w in toks[1:]):
            return False
        return True

    if first_tok.upper() in ROMAN_NUMERALS:
        return True

    if first_tok in _NUMBER_WORDS:
        # Reject "One Hundred" / "One Thousand" (not a sequential volume like "Volume One" / "Magik Four")
        if len(toks) >= 2 and toks[1] in ("hundred", "thousand"):
            return False
        return True

    # Otherwise there are non-numeric extra words BEFORE any volume number (e.g. "Explorations 22",
    # "The Yearbook 2009", "in Ibiza 2010", "Year Mix 2024", "Progressive Trance", "Catalogue CD19", "Sampler") -> REJECT!
    return False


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
