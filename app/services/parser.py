"""Compilation, DJ-mix (Mixed/Unmixed), and Artist Album parser, query builder, and scoring engine."""

import json
import re
from dataclasses import dataclass, field
from typing import Optional

from app.models import QualityProfile, Release, Series
from app.utils import extract_year, normalize_text

QUALITY_RANK = {
    "FLAC 24bit": 100,
    "FLAC": 90,
    "ALAC": 88,
    "WAV": 85,
    "MP3 320": 70,
    "OGG 320": 68,
    "MP3 V0": 65,
    "AAC 256": 60,
    "MP3 V2": 55,
    "MP3": 45,
    "Unknown": 20,
}

_QUALITY_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("FLAC 24bit", re.compile(r"\b(?:24\s*-?\s*bit|24bit|24[\-/](?:44|48|88|96|192))\b.*\bflac\b|\bflac\b.*\b(?:24\s*-?\s*bit|24bit|24[\-/](?:44|48|88|96|192))\b", re.IGNORECASE)),
    ("FLAC", re.compile(r"\b(?:flac|lossless|cd[\-\s]?flac|web[\-\s]?flac)\b", re.IGNORECASE)),
    ("ALAC", re.compile(r"\balac\b", re.IGNORECASE)),
    ("WAV", re.compile(r"\bwav\b", re.IGNORECASE)),
    ("MP3 320", re.compile(r"\b(?:320\s*k?bps?|mp3[\-\s]?320|cbr\s*320)\b", re.IGNORECASE)),
    ("OGG 320", re.compile(r"\bogg\b", re.IGNORECASE)),
    ("MP3 V0", re.compile(r"\b(?:v0|vbr[\-\s]?v0|mp3[\-\s]?v0)\b", re.IGNORECASE)),
    ("AAC 256", re.compile(r"\b(?:aac|m4a|itunes|256\s*k?bps?)\b", re.IGNORECASE)),
    ("MP3 V2", re.compile(r"\b(?:v2|vbr[\-\s]?v2)\b", re.IGNORECASE)),
    ("MP3", re.compile(r"\b(?:mp3|vbr|192\s*k?bps?)\b", re.IGNORECASE)),
]

_SINGLE_TRACK_NOISE = re.compile(
    r"\b(?:single|ep|vinyl\s*12|12\s*inch|promo\s*single|radio\s*edit|extended\s*mix\s*only)\b",
    re.IGNORECASE,
)

_UNMIXED_RE = re.compile(r"\b(?:unmixed|full\s*length|extended\s*versions?|club\s*versions?)\b", re.IGNORECASE)
_MIXED_ONLY_RE = re.compile(r"\b(?:continuous\s*mix|dj[\-\s]?mix|mixed\s*by|mixed\s*edition|mixed\s*cd)\b", re.IGNORECASE)
_BOTH_EDITIONS_RE = re.compile(r"\b(?:mixed\s*(?:and|&|\+|\/)\s*unmixed|unmixed\s*(?:and|&|\+|\/)\s*mixed)\b", re.IGNORECASE)


@dataclass
class ScoredCandidate:
    title: str
    quality: str
    score: int
    rejected: bool
    rejection_reasons: list[str] = field(default_factory=list)
    score_breakdown: list[str] = field(default_factory=list)


def detect_quality(release_name: str) -> str:
    """Detect audio format/quality from a release title or folder name."""
    text = release_name or ""
    for quality, pattern in _QUALITY_PATTERNS:
        if pattern.search(text):
            return quality
    return "Unknown"


def build_search_queries(series: Series, release: Release) -> list[str]:
    """
    Generate prioritized search queries tailored to:
    - Artist studio albums (`entry_kind == 'artist'`)
    - Mix Series (`edition == 'mixed'` or `'unmixed'`)
    - Standard Compilations (`entry_kind == 'compilation'`)
    """
    queries: list[str] = []
    seen: set[str] = set()

    def _add(q: str) -> None:
        cleaned = re.sub(r"\s+", " ", q).strip()
        key = cleaned.lower()
        if cleaned and key not in seen:
            seen.add(key)
            queries.append(cleaned)

    s_title = series.title.strip()
    r_title = release.title.strip()
    edition = (release.edition or "standard").lower()

    # Artist studio album queries
    if (series.entry_kind or "series") == "artist":
        clean_album = re.sub(r"[:\-–—]+", " ", r_title)
        _add(f"{s_title} {clean_album}")
        if release.year:
            _add(f"{s_title} {clean_album} {release.year}")
        return queries[:3]

    vol = (release.volume_number or "").strip()
    vol_unpadded = vol.lstrip("0") or vol
    mixer = (release.mixer or "").strip()
    is_real_mixer = bool(mixer and mixer.lower() not in {"various artists", "various", "va", "unknown"})

    # For unmixed editions, prioritize explicit "unmixed" query first!
    if edition == "unmixed":
        if vol:
            _add(f"{s_title} {vol_unpadded} unmixed")
        if normalize_text(s_title) in normalize_text(r_title):
            _add(f"{re.sub(r'[:\-–—]+', ' ', r_title)} unmixed")
        elif vol:
            _add(f"{s_title} Vol {vol_unpadded} unmixed")

    if normalize_text(s_title) in normalize_text(r_title):
        _add(re.sub(r"[:\-–—]+", " ", r_title))
    elif vol:
        _add(f"{s_title} {vol_unpadded}")
        if vol != vol_unpadded:
            _add(f"{s_title} {vol}")
    else:
        _add(f"{s_title} {r_title}")

    if vol:
        _add(f"{s_title} {vol_unpadded}")
        if len(vol_unpadded) <= 2 and vol_unpadded.isdigit():
            _add(f"{s_title} Vol {vol_unpadded}")
            if vol != vol_unpadded:
                _add(f"{s_title} {vol}")

    if is_real_mixer and edition != "unmixed":
        primary_mixer = mixer.split(",")[0].split("&")[0].strip()
        if vol:
            _add(f"{primary_mixer} {s_title} {vol_unpadded}")
        else:
            _add(f"{primary_mixer} {r_title}")

    if release.year and str(release.year) not in (vol or ""):
        _add(f"{s_title} {release.year}")

    return queries[:4]


def _extract_candidate_numbers(candidate_norm: str, series_norm: str) -> set[str]:
    remainder = candidate_norm
    if series_norm:
        remainder = remainder.replace(series_norm, " ")

    remainder = re.sub(
        r"\b(?:320|256|192|160|128|96|64|44|48|88|16|24)\s*(?:kbps|bit|khz)?\b",
        " ",
        remainder,
    )
    remainder = re.sub(r"\b\d+\s*(?:cd|disc|lp|vinyl|flac|mp3)\b", " ", remainder)
    remainder = re.sub(r"\b(?:cd|disc)\s*\d+\b", " ", remainder)

    nums: set[str] = set()
    for match in re.finditer(r"\b0*(\d{1,4})\b", remainder):
        val = match.group(1)
        nums.add(val)
        if len(val) == 1:
            nums.add(f"0{val}")
    return nums


def score_candidate(
    candidate_title: str,
    series: Series,
    release: Release,
    profile: Optional[QualityProfile] = None,
    size_bytes: int = 0,
    seeders: Optional[int] = None,
    protocol: str = "torrent",
) -> ScoredCandidate:
    """Score how accurately a candidate matches a Mix Series edition, Compilation, or Artist Album."""
    cand_norm = normalize_text(candidate_title)
    series_norm = normalize_text(series.title)
    rel_norm = normalize_text(release.title)
    quality = detect_quality(candidate_title)
    entry_kind = (series.entry_kind or "series").lower()
    edition = (release.edition or "standard").lower()

    score = 0
    breakdown: list[str] = []
    reasons: list[str] = []

    if entry_kind == "artist":
        # --- Artist Studio Album Matching ---
        artist_tokens = [t for t in series_norm.split() if len(t) > 1]
        artist_hits = [t for t in artist_tokens if re.search(rf"\b{re.escape(t)}\b", cand_norm)]
        artist_ratio = len(artist_hits) / max(1, len(artist_tokens))
        if artist_ratio >= 0.8:
            score += 35
            breakdown.append(f"+35 Artist match ({series.title})")
        elif artist_ratio >= 0.5:
            score += 15
            breakdown.append("+15 Partial artist match")
        else:
            reasons.append(f"Artist mismatch ('{series.title}')")

        album_tokens = [t for t in rel_norm.split() if len(t) > 1 and t not in {"the", "of", "and", "a"}]
        if not album_tokens:
            album_tokens = rel_norm.split()
        album_hits = [t for t in album_tokens if re.search(rf"\b{re.escape(t)}\b", cand_norm)]
        album_ratio = len(album_hits) / max(1, len(album_tokens))
        if album_ratio >= 1.0:
            score += 35
            breakdown.append(f"+35 Album title match ({release.title})")
        elif album_ratio >= 0.7:
            score += 22
            breakdown.append("+22 Strong album title match")
        else:
            reasons.append(f"Album title mismatch ('{release.title}')")

        if release.year:
            cand_year = extract_year(candidate_title)
            if cand_year == release.year:
                score += 10
                breakdown.append(f"+10 Year match ({release.year})")
            elif cand_year and abs(cand_year - release.year) >= 4:
                score -= 8
                breakdown.append(f"-8 Year mismatch ({cand_year} vs {release.year})")

        if _SINGLE_TRACK_NOISE.search(candidate_title):
            reasons.append("Looks like a single/EP rather than a studio album")

    else:
        # --- Mix Series / Compilation Matching ---
        series_tokens = [t for t in series_norm.split() if len(t) > 1 and t not in {"the", "of", "and", "in", "a", "an"}]
        if not series_tokens:
            series_tokens = series_norm.split()

        matched_series_tokens = [t for t in series_tokens if re.search(rf"\b{re.escape(t)}\b", cand_norm)]
        series_ratio = len(matched_series_tokens) / max(1, len(series_tokens))

        if series_ratio >= 1.0:
            score += 35
            breakdown.append("+35 Full series name match")
        elif series_ratio >= 0.75:
            score += 24
            breakdown.append("+24 Strong series name match")
        elif series_ratio >= 0.5:
            score += 10
            breakdown.append("+10 Partial series name match")
        else:
            reasons.append(f"Series title mismatch ('{series.title}')")

        target_vol = (release.volume_number or "").strip()
        if target_vol:
            target_unpadded = target_vol.lstrip("0") or target_vol
            target_is_year = target_unpadded.isdigit() and 1960 <= int(target_unpadded) <= 2035
            cand_nums = _extract_candidate_numbers(cand_norm, series_norm)

            if target_unpadded in cand_nums or target_vol in cand_nums:
                score += 35
                breakdown.append(f"+35 Exact volume match ({target_vol})")
            else:
                explicit_wrong = re.search(
                    r"(?:vol(?:ume)?|no|pt|part|#|episode)\s*0*(\d{1,4})\b",
                    cand_norm,
                )
                if explicit_wrong and explicit_wrong.group(1) != target_unpadded:
                    reasons.append(f"Wrong volume number (found {explicit_wrong.group(1)}, want {target_vol})")
                elif target_is_year:
                    cand_year = extract_year(candidate_title)
                    if cand_year and str(cand_year) != target_unpadded:
                        reasons.append(f"Wrong edition year (found {cand_year}, want {target_vol})")
                    else:
                        reasons.append(f"Missing volume/year {target_vol}")
                else:
                    reasons.append(f"Missing volume number {target_vol}")
        else:
            rel_tokens = [t for t in rel_norm.split() if len(t) > 2]
            if rel_tokens:
                rel_hits = sum(1 for t in rel_tokens if t in cand_norm)
                ratio = rel_hits / len(rel_tokens)
                if ratio >= 0.7:
                    score += 30
                    breakdown.append("+30 Strong release title match")
                elif ratio >= 0.45:
                    score += 15
                    breakdown.append("+15 Partial release title match")
                else:
                    reasons.append("Release title mismatch")

        # Mixer / DJ bonus
        mixer = (release.mixer or "").strip()
        if mixer and mixer.lower() not in {"various artists", "various", "va", "unknown"}:
            mixer_tokens = [t for t in normalize_text(mixer).split() if len(t) > 2]
            if mixer_tokens and any(re.search(rf"\b{re.escape(t)}\b", cand_norm) for t in mixer_tokens):
                score += 12
                breakdown.append(f"+12 Mixer/DJ match ({mixer})")

        # Release year match
        if release.year:
            cand_year = extract_year(candidate_title)
            if cand_year == release.year:
                score += 8
                breakdown.append(f"+8 Release year match ({release.year})")
            elif cand_year and abs(cand_year - release.year) >= 3 and not target_vol:
                score -= 10
                breakdown.append(f"-10 Year mismatch ({cand_year} vs {release.year})")

        # Mixed vs Unmixed Edition enforcement
        has_both = bool(_BOTH_EDITIONS_RE.search(candidate_title))
        has_unmixed = bool(_UNMIXED_RE.search(candidate_title))
        has_mixed_only = bool(_MIXED_ONLY_RE.search(candidate_title))

        if edition == "unmixed":
            if has_unmixed or has_both:
                score += 18
                breakdown.append("+18 Unmixed edition match")
            elif has_mixed_only:
                reasons.append("Candidate is Mixed/Continuous Mix, wanted Unmixed edition")
            else:
                # Standard scene releases without "unmixed" are usually the retail Mixed CD
                reasons.append("No 'Unmixed' indicator found (wanted Unmixed edition)")
        elif edition == "mixed":
            if has_unmixed and not has_both:
                reasons.append("Candidate is Unmixed, wanted Mixed edition")
            elif has_mixed_only or has_both:
                score += 10
                breakdown.append("+10 Mixed edition match")

        if _SINGLE_TRACK_NOISE.search(candidate_title) and not re.search(r"\b(?:2cd|3cd|4cd|compilation|mix|unmixed)\b", candidate_title, re.IGNORECASE):
            score -= 20
            breakdown.append("-20 Looks like single/promo rather than full compilation")

        if re.search(r"\b(?:2cd|3cd|4cd|5cd|mixed|unmixed|compilation|va\b)", candidate_title, re.IGNORECASE):
            score += 5
            breakdown.append("+5 Compilation/multi-disc indicator")

    # Quality Profile enforcement
    if profile is not None:
        allowed = json.loads(profile.allowed_qualities or "[]")
        preferred = json.loads(profile.preferred_words or "[]")
        rejected_words = json.loads(profile.rejected_words or "[]")

        if allowed and quality != "Unknown" and quality not in allowed:
            reasons.append(f"Quality '{quality}' not allowed by profile '{profile.name}'")
        elif quality in allowed:
            idx = allowed.index(quality)
            q_bonus = max(4, 16 - idx * 3)
            score += q_bonus
            breakdown.append(f"+{q_bonus} Allowed quality ({quality})")

        for word in rejected_words:
            if word and word.lower() in candidate_title.lower():
                reasons.append(f"Contains rejected term '{word}'")

        for word in preferred:
            if word and word.lower() in candidate_title.lower():
                score += 4
                breakdown.append(f"+4 Preferred term '{word}'")

        if score < profile.min_score and not reasons:
            reasons.append(f"Score {score} below profile minimum ({profile.min_score})")
    else:
        q_bonus = int(QUALITY_RANK.get(quality, 20) / 10)
        score += q_bonus
        breakdown.append(f"+{q_bonus} Quality ({quality})")

    if size_bytes and size_bytes < 25 * 1024 * 1024:
        reasons.append("Suspiciously small size (<25 MB) for an album/compilation")

    if protocol == "torrent" and seeders is not None:
        if seeders == 0:
            reasons.append("0 seeders")
        elif seeders >= 5:
            score += 4
            breakdown.append(f"+4 Healthy seeders ({seeders})")

    return ScoredCandidate(
        title=candidate_title,
        quality=quality,
        score=max(0, score),
        rejected=len(reasons) > 0,
        rejection_reasons=reasons,
        score_breakdown=breakdown,
    )


_LOOSE_STOPWORDS = {"the", "of", "and", "in", "a", "an", "to", "for", "feat", "ft", "featuring", "original", "mix"}


def score_loose_track_candidate(
    candidate_title: str,
    artist: str,
    track_title: str,
    size_bytes: int = 0,
    seeders: Optional[int] = None,
    protocol: str = "torrent",
    extra: Optional[dict] = None,
) -> ScoredCandidate:
    """Score a search result for an individual Loose Track, Single, EP, or Remix."""
    cand_norm = normalize_text(candidate_title)
    art_norm = normalize_text(artist)
    ttl_norm = normalize_text(track_title)
    quality = detect_quality(candidate_title)

    score = 0
    breakdown: list[str] = []
    reasons: list[str] = []

    art_tokens = [t for t in art_norm.split() if len(t) > 1 and t not in _LOOSE_STOPWORDS]
    if not art_tokens and art_norm:
        art_tokens = art_norm.split()
    if art_tokens:
        art_hits = [t for t in art_tokens if re.search(rf"\b{re.escape(t)}\b", cand_norm) or t in cand_norm]
        art_ratio = len(art_hits) / len(art_tokens)
        if art_ratio >= 0.8:
            score += 32
            breakdown.append(f"+32 Artist match ({artist})")
        elif art_ratio >= 0.5:
            score += 16
            breakdown.append("+16 Partial artist match")
        else:
            reasons.append(f"Artist mismatch ('{artist}')")

    ttl_tokens = [t for t in ttl_norm.split() if len(t) > 1 and t not in _LOOSE_STOPWORDS]
    if not ttl_tokens and ttl_norm:
        ttl_tokens = ttl_norm.split()
    if ttl_tokens:
        ttl_hits = [t for t in ttl_tokens if re.search(rf"\b{re.escape(t)}\b", cand_norm) or t in cand_norm]
        ttl_ratio = len(ttl_hits) / len(ttl_tokens)
        if ttl_ratio >= 0.9:
            score += 38
            breakdown.append(f"+38 Exact track/release match")
        elif ttl_ratio >= 0.6:
            score += 24
            breakdown.append("+24 Strong track/release match")
        elif ttl_ratio >= 0.35:
            score += 10
            breakdown.append("+10 Partial title match")
        else:
            reasons.append(f"Title mismatch ('{track_title}')")

    q_bonus = int(QUALITY_RANK.get(quality, 20) / 5)
    score += q_bonus
    if quality != "Unknown":
        breakdown.append(f"+{q_bonus} Quality ({quality})")

    if re.search(r"\b(?:extended|club|original|dub|remix|12\s*inch|maxi|web|single|ep)\b", candidate_title, re.IGNORECASE):
        score += 6
        breakdown.append("+6 DJ / Single format indicator")

    if extra and extra.get("single_file"):
        score += 6
        breakdown.append("+6 Direct single audio file")

    if size_bytes and size_bytes < 1_500_000:
        reasons.append("Too small (<1.5 MB) for a full track")
    elif size_bytes and size_bytes > 1_200_000_000:
        score -= 12
        breakdown.append("-12 Very large archive (>1.2 GB)")

    if protocol == "torrent" and seeders is not None:
        if seeders == 0:
            reasons.append("0 seeders")
        elif seeders >= 3:
            score += 5
            breakdown.append(f"+5 Healthy seeders ({seeders})")
    elif protocol == "soulseek" and extra:
        if extra.get("has_free_slot"):
            score += 8
            breakdown.append("+8 Free Soulseek slot")

    return ScoredCandidate(
        title=candidate_title,
        quality=quality,
        score=max(0, score),
        rejected=len(reasons) > 0,
        rejection_reasons=reasons,
        score_breakdown=breakdown,
    )
