#!/usr/bin/env python3
"""CLI JSON bridge for unofficial-api-for-xhamster (xhamster_api)."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode, urljoin, urlsplit, urlunsplit

# Ensure local .pydeps directory is importable even if invoked outside server.js
_BACKEND_DIR = Path(__file__).resolve().parent.parent
_PYDEPS_DIR = _BACKEND_DIR / ".pydeps"
if _PYDEPS_DIR.is_dir() and str(_PYDEPS_DIR) not in sys.path:
    sys.path.insert(0, str(_PYDEPS_DIR))

import chompjs
from base_api import BaseCore, make_iterator_config
from base_api.modules.config import RuntimeConfig
from base_api.modules.urls import FetchedText
from selectolax.lexbor import LexborHTMLParser
from xhamster_api import Client

# Keep third-party INFO/WARNING chatter out of stderr/stdout unless critical
logging.disable(logging.WARNING)

XH_BASE = "https://xhamster.com"
XH_MIRRORS = (
    "https://xhamster.com",
    "https://xhamster.desi",
    "https://xhamster1.desi",
    "https://xhamster19.com",
    "https://xhamster2.com",
    "https://xhamster43.com",
    "https://ge.xhamster.com",
)
_XH_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)?xhamster(?:\d*\.(?:com|desi)|\.desi|\.com)$", re.I)
_ORIGIN_CACHE_PATH = Path("/tmp/xh_working_origin_v1.json")
_ORIGIN_CACHE_TTL_SEC = 20 * 60


def _is_xh_web_url(url: str) -> bool:
    try:
        host = (urlsplit(str(url)).hostname or "").lower()
        return bool(host and _XH_HOST_RE.match(host))
    except Exception:
        return False


def _rewrite_xh_origin(url: str, origin: str) -> str:
    if not origin or not _is_xh_web_url(url):
        return url
    target = urlsplit(origin)
    parsed = urlsplit(url)
    return urlunsplit((target.scheme, target.netloc, parsed.path, parsed.query, parsed.fragment))


def _canonical_xh_url(url: str) -> str:
    return _rewrite_xh_origin(url, XH_BASE)


def _read_cached_origin() -> str:
    try:
        if not _ORIGIN_CACHE_PATH.is_file():
            return ""
        data = json.loads(_ORIGIN_CACHE_PATH.read_text(encoding="utf-8"))
        origin = str(data.get("origin") or "").rstrip("/")
        ts = float(data.get("ts") or 0)
        if origin and (time.time() - ts) < _ORIGIN_CACHE_TTL_SEC:
            return origin
    except Exception:
        pass
    return ""


def _write_cached_origin(origin: str) -> None:
    try:
        if not origin:
            return
        _ORIGIN_CACHE_PATH.write_text(
            json.dumps({"origin": origin.rstrip("/"), "ts": time.time()}),
            encoding="utf-8",
        )
    except Exception:
        pass


def _clear_cached_origin(origin: str) -> None:
    try:
        if _read_cached_origin() == origin.rstrip("/"):
            _ORIGIN_CACHE_PATH.unlink(missing_ok=True)
    except Exception:
        pass


def _should_failover_error(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None)
    if status in (404, 410):
        return False
    msg = str(exc).lower()
    if "http 404" in msg or "http 410" in msg or "resource gone" in msg:
        return False
    return True


class ResilientXhCore(BaseCore):
    """Wraps BaseCore to transparently rotate across unblocked xHamster mirrors and HTTP/1.1."""

    def __init__(self, rc: RuntimeConfig) -> None:
        super().__init__(rc)
        self.active_origin: str = _read_cached_origin() or (os.environ.get("XH_BASE") or "").strip().rstrip("/") or XH_BASE
        self.dead_origins: set[str] = set()
        self._tried_h1_fallback = False

    def _candidate_origins(self) -> list[str]:
        ordered: list[str] = []
        env_base = (os.environ.get("XH_BASE") or "").strip().rstrip("/")
        cached = _read_cached_origin()
        for cand in (env_base, cached, self.active_origin, *XH_MIRRORS):
            if cand and cand not in ordered and cand not in self.dead_origins:
                ordered.append(cand)
        return ordered or [XH_BASE]

    async def _reset_session(self, *, http_version: str | None = None, doh: str | None = None) -> None:
        if self.session is not None:
            try:
                await self.session.close()
            except Exception:
                pass
            self.session = None
        if http_version:
            self.configuration.http_version = http_version
        if doh is not None:
            self.configuration.dns_over_https = doh
        self.initialize_session()

    async def request(self, url: str, **kwargs: Any):
        if not _is_xh_web_url(url):
            return await super().request(url, **kwargs)

        orig_headers = dict(kwargs.get("headers") or {})
        last_exc: Exception | None = None

        for attempt_mode in ("primary", "http1_fallback"):
            if attempt_mode == "http1_fallback":
                if self._tried_h1_fallback:
                    break
                self._tried_h1_fallback = True
                self.dead_origins.clear()
                doh_url = (os.environ.get("XH_DOH_URL") or "https://cloudflare-dns.com/dns-query").strip()
                await self._reset_session(http_version="v1", doh=doh_url)

            for origin in self._candidate_origins():
                target_url = _rewrite_xh_origin(url, origin)
                req_headers = dict(orig_headers)
                if "Referer" in req_headers:
                    req_headers["Referer"] = _rewrite_xh_origin(req_headers["Referer"], origin)
                if "Origin" in req_headers:
                    req_headers["Origin"] = origin
                call_kwargs = {**kwargs}
                if req_headers:
                    call_kwargs["headers"] = req_headers

                try:
                    resp = await super().request(target_url, **call_kwargs)
                    self.active_origin = origin
                    _write_cached_origin(origin)
                    return resp
                except Exception as exc:
                    last_exc = exc
                    if not _should_failover_error(exc):
                        # HTTP 404/410 from a reachable origin proves this mirror is healthy
                        self.active_origin = origin
                        _write_cached_origin(origin)
                        raise
                    self.dead_origins.add(origin)
                    _clear_cached_origin(origin)
                    continue

        assert last_exc is not None
        raise last_exc

    async def fetch_text(self, url: str, **kwargs: Any) -> str:
        res = await super().fetch_text(url, **kwargs)
        if isinstance(res, FetchedText) and _is_xh_web_url(getattr(res, "url", "")):
            return FetchedText(res, url=_canonical_xh_url(res.url), headers=res.headers)
        return res


def _make_client() -> Client:
    rc = RuntimeConfig()
    rc.request_attempts = 1
    rc.timeout = 8
    rc.ip_resolve = int(os.environ.get("XH_IPRESOLVE", os.environ.get("CURL_IPRESOLVE", "1")) or "1")
    proxy = (os.environ.get("XH_PROXY") or os.environ.get("HTTPS_PROXY") or "").strip()
    if proxy:
        rc.proxy = proxy
    doh = (os.environ.get("XH_DOH_URL") or "").strip()
    if doh:
        rc.dns_over_https = doh
    return Client(ResilientXhCore(rc))


def _extract_initials(html: str) -> dict[str, Any]:
    if not html:
        return {}
    try:
        parser = LexborHTMLParser(html)
        script = parser.css_first("script#initials-script")
        if script and "window.initials=" in script.text():
            raw = script.text().split("window.initials=", 1)[1].strip().rstrip(";")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = chompjs.parse_js_object(raw)
            return parsed if isinstance(parsed, dict) else {}
    except Exception:
        pass
    return {}


def _clean_profile_name(name: str | None) -> str:
    if not name:
        return ""
    cleaned = re.sub(r"\s+Porn Videos(?:\s+on\s+xHamster)?\s*$", "", name.strip(), flags=re.I)
    return cleaned.strip()


def _abs_xh_url(url: str | None) -> str:
    if not url:
        return ""
    url = str(url).strip()
    if url.startswith("//"):
        url = f"https:{url}"
    elif url.startswith("/"):
        url = urljoin(XH_BASE, url)
    return _canonical_xh_url(url) if _is_xh_web_url(url) else url


def _slug_from_url(url: str) -> str:
    path = urlsplit(url).path.strip("/")
    return path.split("/")[-1] if path else ""


def _collect_video_thumbs_map(initials: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Collect extra metadata (landing/author, resolution flags, pagination) keyed by video id/url."""
    by_key: dict[str, dict[str, Any]] = {}
    paging: dict[str, Any] = {}
    lp = initials.get("layoutPage") if isinstance(initials.get("layoutPage"), dict) else {}

    candidate_blocks = [
        initials.get("searchResult"),
        lp.get("videoListProps"),
        initials.get("trendingVideoSectionComponent", {}).get("videoListProps")
        if isinstance(initials.get("trendingVideoSectionComponent"), dict)
        else None,
        initials.get("newestVideoSectionComponent", {}).get("videoListProps")
        if isinstance(initials.get("newestVideoSectionComponent"), dict)
        else None,
        initials.get("videoListProps"),
    ]

    for block in candidate_blocks:
        if not isinstance(block, dict):
            continue
        if not paging:
            pg = (
                block.get("pagination")
                or block.get("paginationProps")
                or lp.get("paginationProps")
                or {}
            )
            if isinstance(pg, dict) and (pg.get("maxPages") or pg.get("active")):
                paging = {
                    "page": int(pg.get("active") or 1),
                    "total_pages": int(pg.get("maxPages") or 1),
                }
        thumbs = block.get("videoThumbProps")
        if not isinstance(thumbs, list):
            continue
        for item in thumbs:
            if not isinstance(item, dict):
                continue
            vid = str(item.get("id") or "")
            page_url = _abs_xh_url(item.get("pageURL"))
            landing = item.get("landing") if isinstance(item.get("landing"), dict) else None
            uploader = None
            if landing and landing.get("name"):
                uploader = {
                    "name": landing.get("name"),
                    "url": _abs_xh_url(landing.get("link")),
                    "avatar": landing.get("logo") or "",
                    "type": landing.get("type") or "creator",
                }
            meta = {
                "uploader": uploader,
                "is_uhd": bool(item.get("isUHD")),
                "is_vr": bool(item.get("isVR")),
                "is_hd": bool(item.get("isHD") or item.get("isFHD") or item.get("isUHD")),
                "created": item.get("created"),
                "preview_thumb": item.get("previewThumbURL") or "",
            }
            if vid:
                by_key[vid] = meta
            if page_url:
                by_key[page_url] = meta

    if not paging:
        pg = lp.get("paginationProps") or initials.get("paginationComponent") or {}
        if isinstance(pg, dict) and (pg.get("maxPages") or pg.get("active")):
            paging = {
                "page": int(pg.get("active") or 1),
                "total_pages": int(pg.get("maxPages") or 1),
            }
    return by_key, paging


def _safe_int(val: Any) -> int | None:
    if val is None or val == "":
        return None
    try:
        return int(float(str(val).replace(",", "").strip()))
    except Exception:
        return None


def _peek(obj: Any, attr: str, default: Any = None) -> Any:
    try:
        return getattr(obj, attr)
    except Exception:
        return default


def _serialize_listing_item(v: Any, extra_map: dict[str, dict[str, Any]], is_short: bool = False) -> dict[str, Any]:
    vid = str(_peek(v, "video_id") or "")
    url = _abs_xh_url(_peek(v, "url", ""))
    extra = extra_map.get(vid) or extra_map.get(url) or {}
    short_flag = bool(is_short or "/shorts/" in url or "/moments/" in url)
    return {
        "id": vid or _slug_from_url(url),
        "title": _peek(v, "title") or "Untitled",
        "url": url,
        "duration": None if short_flag else _safe_int(_peek(v, "duration")),
        "views": _safe_int(_peek(v, "views")),
        "thumbnail": _abs_xh_url(_peek(v, "thumbnail")),
        "preview_video": _abs_xh_url(_peek(v, "preview_video")),
        "uploader": extra.get("uploader"),
        "is_hd": extra.get("is_hd", True),
        "is_uhd": extra.get("is_uhd", False),
        "is_vr": extra.get("is_vr", False),
        "is_short": short_flag,
    }


def _build_search_url(args: argparse.Namespace) -> str:
    path = quote(str(args.query or ""), safe="")
    base = f"{XH_BASE}/search/{path}" if path else f"{XH_BASE}/search"
    params: dict[str, Any] = {}
    if args.quality and args.quality != "all" and not args.vr:
        params["quality"] = args.quality
    if args.sort:
        params["sort"] = args.sort
    if args.category:
        cats = [c.strip() for c in str(args.category).split(",") if c.strip()]
        if len(cats) == 1:
            params["cats"] = cats[0]
        elif cats:
            params["cats"] = cats
    if args.vr:
        params["format"] = "vr"
    if args.full_length:
        params["length"] = "full"
    if args.min_duration:
        params["min-duration"] = str(args.min_duration)
    if args.date:
        params["date"] = args.date
    if args.production:
        params["prod"] = args.production
    if args.fps:
        params["fps"] = str(args.fps)
    params["page"] = int(args.page or 1)
    return f"{base}?{urlencode(params, doseq=True)}"


async def cmd_search(client: Client, args: argparse.Namespace) -> dict[str, Any]:
    cfg = make_iterator_config(load_specific_sources=())
    cats: str | list[str] | None = None
    if args.category:
        split_cats = [c.strip() for c in str(args.category).split(",") if c.strip()]
        cats = split_cats[0] if len(split_cats) == 1 else (split_cats or None)

    quality = None if (not args.quality or args.quality == "all") else args.quality
    page = max(1, int(args.page or 1))
    query = (args.query or "").strip()
    sort_by = args.sort or (None if (query or cats or args.vr or args.date or args.production or args.min_duration or args.fps) else "best")

    stream = client.search_videos(
        query=query,
        minimum_quality=quality,
        sort_by=sort_by,
        category=cats,
        vr=bool(args.vr),
        full_length_only=bool(args.full_length),
        min_duration=str(args.min_duration) if args.min_duration else None,
        date=args.date or None,
        production=args.production or None,
        fps=str(args.fps) if args.fps else None,
        pages=1,
        iterator_config=cfg,
        start_page=page,
    )

    raw_items: list[Any] = []
    async for res in stream:
        if res.succeeded and res.item is not None:
            raw_items.append(res.item)

    # Cache hit when matching URL was just fetched inside search_videos
    extra_map: dict[str, dict[str, Any]] = {}
    paging: dict[str, Any] = {}
    try:
        cached_url = _build_search_url(
            argparse.Namespace(**{**vars(args), "sort": sort_by, "quality": quality or "all"})
        )
        html = await client.core.fetch_text(cached_url)
        extra_map, paging = _collect_video_thumbs_map(_extract_initials(html))
    except Exception:
        pass

    items = [_serialize_listing_item(v, extra_map) for v in raw_items]
    total_pages = paging.get("total_pages") or (page + 1 if len(items) >= 24 else page)
    return {
        "ok": True,
        "page": page,
        "total_pages": total_pages,
        "has_more": page < total_pages and len(items) > 0,
        "count": len(items),
        "items": items,
    }


async def _prefer_h264_hls(client: Client, m3u8_url: str | None) -> tuple[str, str]:
    """Return (preferred_stream_url, raw_m3u8_url); swaps .av1.mp4.m3u8 -> .h264.mp4.m3u8 if CDN serves H264."""
    raw = (m3u8_url or "").strip()
    if not raw:
        return "", ""
    if ".av1.mp4.m3u8" in raw:
        candidate = raw.replace(".av1.mp4.m3u8", ".h264.mp4.m3u8")
        try:
            ref = getattr(client.core, "active_origin", XH_BASE)
            client.core.initialize_session()
            resp = await client.core.session.get(
                candidate,
                headers={"Referer": f"{ref}/"},
                timeout=8,
            )
            if resp.status_code == 200 and "#EXTM3U" in (resp.text or ""):
                return candidate, raw
        except Exception:
            pass
    return raw, raw


async def cmd_video(client: Client, args: argparse.Namespace) -> dict[str, Any]:
    url = _canonical_xh_url(_abs_xh_url(args.url))
    if not url or not _is_xh_web_url(url):
        raise ValueError("A valid xhamster URL is required")

    is_short = "/shorts/" in url or "/moments/" in url
    if is_short:
        media = await client.get_short(url, load_html=True)
    else:
        media = await client.get_video(url, load_html=True)

    preferred_m3u8, raw_m3u8 = await _prefer_h264_hls(client, getattr(media, "m3u8_base_url", ""))

    # Extract rich clickable profiles/categories from cached HTML
    uploader_obj: dict[str, Any] | None = None
    pornstar_objs: list[dict[str, Any]] = []
    category_objs: list[dict[str, Any]] = []
    related_items: list[dict[str, Any]] = []

    try:
        html = await client.core.fetch_text(url)
        initials = _extract_initials(html)
        tags_comp = initials.get("videoTagsComponent", {}).get("tags", [])
        if isinstance(tags_comp, list):
            for entry in tags_comp:
                if not isinstance(entry, dict):
                    continue
                tname = entry.get("name")
                turl = _abs_xh_url(entry.get("url"))
                if not tname or not turl or "faphouse.com" in turl:
                    continue
                if entry.get("isUploader") or entry.get("isUser") or entry.get("isChannel") or entry.get("isCreator"):
                    kind = "channel" if entry.get("isChannel") else ("pornstar" if entry.get("isPornstar") and not entry.get("isCreator") else "creator")
                    sub_m = entry.get("subscriptionModel") or {}
                    candidate_uploader = {
                        "name": tname,
                        "url": turl,
                        "avatar": _abs_xh_url(entry.get("thumbUrl")),
                        "type": kind,
                        "subscribers": _safe_int(sub_m.get("subscribers")) if isinstance(sub_m, dict) else None,
                    }
                    if entry.get("isUploader") or uploader_obj is None:
                        uploader_obj = candidate_uploader
                if entry.get("isPornstar") and not entry.get("isCreator"):
                    pornstar_objs.append({
                        "name": tname,
                        "url": turl,
                        "avatar": _abs_xh_url(entry.get("thumbUrl")),
                        "type": "pornstar",
                    })
                elif entry.get("isCategory"):
                    category_objs.append({
                        "name": tname,
                        "slug": entry.get("slug") or _slug_from_url(turl),
                        "url": turl,
                    })

        # Also check moment landing if short
        moment_landing = (
            initials.get("layoutPage", {}).get("momentProps", {}).get("landing")
            if is_short and isinstance(initials.get("layoutPage"), dict)
            else None
        )
        if isinstance(moment_landing, dict) and moment_landing.get("name") and not uploader_obj:
            uploader_obj = {
                "name": moment_landing.get("name"),
                "url": _abs_xh_url(moment_landing.get("link")),
                "avatar": _abs_xh_url(moment_landing.get("logo")),
                "type": moment_landing.get("type") or "creator",
                "subscribers": _safe_int(moment_landing.get("subscribers")),
            }

        # Fallback from videoModel.author
        author_model = initials.get("videoModel", {}).get("author")
        if isinstance(author_model, dict) and author_model.get("name") and not uploader_obj:
            uploader_obj = {
                "name": author_model.get("name"),
                "url": _abs_xh_url(author_model.get("pageURL")),
                "avatar": "",
                "type": "creator",
                "subscribers": None,
            }

        # Related videos from video page if present
        rel_props = (
            initials.get("relatedVideosComponent", {}).get("videoTabInitialData", {}).get("videoListProps", {}).get("videoThumbProps")
            or initials.get("layoutPage", {}).get("relatedVideosProps", {}).get("videoThumbProps")
            or []
        )
        if isinstance(rel_props, list):
            for rv in rel_props[:16]:
                if not isinstance(rv, dict) or not rv.get("pageURL"):
                    continue
                rurl = _abs_xh_url(rv.get("pageURL"))
                if "/shorts/" in rurl or "/moments/" in rurl:
                    continue
                r_land = rv.get("landing") if isinstance(rv.get("landing"), dict) else None
                related_items.append({
                    "id": str(rv.get("id") or _slug_from_url(rurl)),
                    "title": rv.get("title") or "Untitled",
                    "url": rurl,
                    "duration": _safe_int(rv.get("duration")),
                    "views": _safe_int(rv.get("views")),
                    "thumbnail": _abs_xh_url(rv.get("imageURL") or rv.get("thumbURL")),
                    "preview_video": _abs_xh_url(rv.get("trailerURL")),
                    "uploader": {
                        "name": r_land.get("name"),
                        "url": _abs_xh_url(r_land.get("link")),
                        "avatar": _abs_xh_url(r_land.get("logo")),
                        "type": r_land.get("type") or "creator",
                    } if r_land and r_land.get("name") else None,
                    "is_hd": True,
                    "is_short": False,
                })
    except Exception:
        pass

    if not uploader_obj:
        up_name = getattr(media, "uploader_name", None) or getattr(media, "author", None)
        up_link = _abs_xh_url(getattr(media, "author_link", None))
        if up_name:
            uploader_obj = {
                "name": up_name,
                "url": up_link or f"{XH_BASE}/creators/{quote(up_name.lower().replace(' ', '-'))}",
                "avatar": _abs_xh_url(getattr(media, "author_logo", None)),
                "type": "creator",
                "subscribers": _safe_int(getattr(media, "uploader_subscribers", None) or getattr(media, "author_subscribers", None)),
            }

    if not pornstar_objs and getattr(media, "pornstars", None):
        for pname in (media.pornstars or []):
            pornstar_objs.append({
                "name": pname,
                "url": f"{XH_BASE}/pornstars/{quote(pname.lower().replace(' ', '-'))}",
                "avatar": "",
                "type": "pornstar",
            })

    if not category_objs and getattr(media, "categories", None):
        for cname in (media.categories or []):
            slug = re.sub(r"[^a-z0-9]+", "-", cname.lower()).strip("-")
            category_objs.append({
                "name": cname,
                "slug": slug,
                "url": f"{XH_BASE}/categories/{slug}",
            })

    return {
        "ok": True,
        "is_short": is_short,
        "video": {
            "id": str(getattr(media, "video_id", None) or _slug_from_url(url)),
            "title": getattr(media, "title", None) or "Untitled",
            "description": getattr(media, "description", None) or "",
            "url": url,
            "stream_url": preferred_m3u8,
            "m3u8_url": preferred_m3u8,
            "m3u8_raw_url": raw_m3u8,
            "thumbnail": _abs_xh_url(getattr(media, "thumbnail", None) or getattr(media, "poster_url", None)),
            "preview_thumbnail": _abs_xh_url(getattr(media, "preview_thumbnail", None)),
            "duration": _safe_int(getattr(media, "duration", None)),
            "views": _safe_int(getattr(media, "views", None)),
            "likes": _safe_int(getattr(media, "likes", None)),
            "dislikes": _safe_int(getattr(media, "dislikes", None)),
            "rating_percentage": _safe_int(getattr(media, "rating_percentage", None)),
            "comments_count": _safe_int(getattr(media, "comments_count", None) or getattr(media, "comment_count", None)),
            "date_ago": getattr(media, "date_ago", None) or "",
            "max_resolution": getattr(media, "max_resolution", None) or ("720p" if is_short else ""),
            "is_hd": bool(getattr(media, "is_hd", True)),
            "is_vr": bool(getattr(media, "is_vr", False)),
            "orientation": getattr(media, "orientation", None) or "straight",
            "tags": list(getattr(media, "tags", None) or []),
            "categories": category_objs,
            "pornstars": pornstar_objs,
            "uploader": uploader_obj,
        },
        "related": related_items,
    }


def _detect_profile_kind(url: str, requested_kind: str | None) -> str:
    if requested_kind in ("creator", "pornstar", "channel"):
        return requested_kind
    low = url.lower()
    if "/pornstars/" in low:
        return "pornstar"
    if "/channels/" in low:
        return "channel"
    return "creator"


async def _open_profile(client: Client, target: str, requested_kind: str | None):
    raw = target.strip()
    candidates: list[tuple[str, str]] = []
    if raw.startswith("http"):
        # Canonicalize mirror domain -> xhamster.com & clean trailing /shorts or /videos
        cleaned = _canonical_xh_url(re.sub(r"/(?:shorts|moments|videos)/?$", "", raw.rstrip("/")))
        k = _detect_profile_kind(cleaned, requested_kind)
        candidates.append((k, cleaned))
        # Fallbacks if URL slug redirects or exists under another entity type
        slug = _slug_from_url(cleaned)
        if slug:
            for alt_k, prefix in (("creator", "creators"), ("pornstar", "pornstars"), ("channel", "channels"), ("creator", "users")):
                alt_u = f"{XH_BASE}/{prefix}/{slug}"
                if alt_u != cleaned:
                    candidates.append((alt_k, alt_u))
            compact_slug = re.sub(r"[-_.]+", "", slug)
            if compact_slug and compact_slug != slug:
                for alt_k, prefix in (("creator", "creators"), ("pornstar", "pornstars"), ("channel", "channels")):
                    candidates.append((alt_k, f"{XH_BASE}/{prefix}/{compact_slug}"))
    else:
        slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw.lower()).strip("-")
        order = (
            [(requested_kind, {"creator": "creators", "pornstar": "pornstars", "channel": "channels"}[requested_kind])]
            if requested_kind in ("creator", "pornstar", "channel")
            else [("creator", "creators"), ("pornstar", "pornstars"), ("channel", "channels"), ("creator", "users")]
        )
        for k, prefix in order:
            candidates.append((k, f"{XH_BASE}/{prefix}/{slug}"))
        compact_slug = re.sub(r"[-_.]+", "", slug)
        if compact_slug and compact_slug != slug:
            for k, prefix in order:
                candidates.append((k, f"{XH_BASE}/{prefix}/{compact_slug}"))

    last_err: Exception | None = None
    for k, u in candidates:
        try:
            if k == "pornstar":
                prof = await client.get_pornstar(u, load_html=True)
            elif k == "channel":
                prof = await client.get_channel(u, load_html=True)
            else:
                prof = await client.get_creator(u, load_html=True)
            return k, prof.resolved_url or u, prof
        except Exception as exc:
            last_err = exc
            continue
    raise RuntimeError(f"Profile could not be loaded: {last_err}")


async def cmd_profile(client: Client, args: argparse.Namespace) -> dict[str, Any]:
    kind, resolved_url, prof = await _open_profile(client, args.url, args.kind)
    tab = "shorts" if args.tab == "shorts" else "videos"
    page = max(1, int(args.page or 1))
    cfg = make_iterator_config(load_specific_sources=())

    raw_items: list[Any] = []
    try:
        stream = (
            prof.get_shorts(pages=1, iterator_config=cfg, start_page=page)
            if tab == "shorts"
            else prof.videos(pages=1, iterator_config=cfg, start_page=page)
        )
        async for res in stream:
            if res.succeeded and res.item is not None:
                raw_items.append(res.item)
    except Exception:
        if tab != "shorts":
            raise

    extra_map: dict[str, dict[str, Any]] = {}
    paging: dict[str, Any] = {}
    try:
        list_url = f"{resolved_url.rstrip('/')}/shorts" if tab == "shorts" else resolved_url
        if page > 1:
            list_url = f"{list_url.rstrip('/')}/{page}"
        html = await client.core.fetch_text(list_url)
        extra_map, paging = _collect_video_thumbs_map(_extract_initials(html))
    except Exception:
        pass

    items = [_serialize_listing_item(it, extra_map, is_short=(tab == "shorts")) for it in raw_items]
    total_pages = paging.get("total_pages") or (page + 1 if len(items) >= 24 else page)

    info_dict = prof.pornstar_information if isinstance(getattr(prof, "pornstar_information", None), dict) else {}
    return {
        "ok": True,
        "profile": {
            "name": _clean_profile_name(getattr(prof, "name", None)) or _slug_from_url(resolved_url),
            "kind": kind,
            "url": resolved_url,
            "avatar_url": _abs_xh_url(getattr(prof, "avatar_url", None)),
            "subscribers_count": getattr(prof, "subscribers_count", None) or "",
            "videos_count": getattr(prof, "videos_count", None) or "",
            "total_views_count": getattr(prof, "total_views_count", None) or "",
            "info": info_dict,
        },
        "tab": tab,
        "page": page,
        "total_pages": total_pages,
        "has_more": page < total_pages and len(items) > 0,
        "count": len(items),
        "items": items,
    }


async def cmd_categories(client: Client, _args: argparse.Namespace) -> dict[str, Any]:
    html = await client.core.fetch_text(f"{XH_BASE}/categories")
    initials = _extract_initials(html)
    lp = initials.get("layoutPage") if isinstance(initials.get("layoutPage"), dict) else {}
    popular = lp.get("popular") if isinstance(lp.get("popular"), dict) else {}
    assignable = popular.get("assignable") if isinstance(popular.get("assignable"), list) else []

    groups: list[dict[str, Any]] = []
    flat: list[dict[str, Any]] = []
    seen: set[str] = set()

    group_labels = {
        "production": "Production & Format",
        "actions": "Actions",
        "fetish": "Fetish",
        "orientation": "Orientation",
        "age": "Age",
        "ethnicity": "Ethnicity & Country",
        "body": "Body Type",
        "hair": "Hair",
        "numberOfPeople": "People",
        "sexToys": "Sex Toys",
        "apparel": "Apparel",
        "scenario": "Scenario",
        "location": "Location",
    }

    for grp in assignable:
        if not isinstance(grp, dict):
            continue
        gid = str(grp.get("id") or "other")
        raw_items = grp.get("items") or []
        cat_items: list[dict[str, Any]] = []
        for it in raw_items:
            if not isinstance(it, dict):
                continue
            name = it.get("name")
            url = _abs_xh_url(it.get("url"))
            slug = _slug_from_url(url)
            if not name or not slug:
                continue
            row = {
                "id": it.get("id"),
                "name": name,
                "slug": slug,
                "url": url,
                "thumb": _abs_xh_url(it.get("thumb")),
                "group": gid,
            }
            cat_items.append(row)
            if slug not in seen:
                seen.add(slug)
                flat.append(row)
        if cat_items:
            groups.append({
                "id": gid,
                "label": group_labels.get(gid, gid.replace("-", " ").title()),
                "items": cat_items,
            })

    return {
        "ok": True,
        "count": len(flat),
        "groups": groups,
        "categories": flat,
    }


async def cmd_profiles(client: Client, args: argparse.Namespace) -> dict[str, Any]:
    kind_plural = args.kind if args.kind in ("creators", "pornstars", "channels") else "creators"
    page = max(1, int(args.page or 1))
    letter = (args.letter or "").strip().lower()
    country = (args.country or "").strip().lower()

    if letter and kind_plural in ("creators", "pornstars", "channels"):
        url = f"{XH_BASE}/{kind_plural}/all/{quote(letter)}"
    elif country and kind_plural in ("creators", "pornstars"):
        url = f"{XH_BASE}/{kind_plural}/country/{quote(country)}"
    else:
        url = f"{XH_BASE}/{kind_plural}"

    if page > 1:
        url = f"{url.rstrip('/')}/{page}"

    html = await client.core.fetch_text(url)
    initials = _extract_initials(html)
    lp = initials.get("layoutPage") if isinstance(initials.get("layoutPage"), dict) else {}

    items: list[dict[str, Any]] = []
    if kind_plural == "channels":
        raw = lp.get("channels") or []
        pg = lp.get("paginationProps") or {}
        for ch in raw:
            if not isinstance(ch, dict) or ch.get("isBlockedByGeo"):
                continue
            curl = _abs_xh_url(ch.get("channelURL"))
            sub = ch.get("subscriptionModel") or {}
            items.append({
                "name": ch.get("channelName") or _slug_from_url(curl),
                "slug": _slug_from_url(curl),
                "url": curl,
                "kind": "channel",
                "avatar_url": _abs_xh_url(ch.get("siteLogoURL") or ch.get("thumbURL")),
                "preview_thumb": _abs_xh_url(ch.get("thumbURL")),
                "videos_count": ch.get("videoCount") or 0,
                "views_count": None,
                "moments_count": 0,
                "subscribers_count": sub.get("subscribers") if isinstance(sub, dict) else None,
                "country": None,
                "is_verified": False,
            })
    else:
        plp = lp.get("pornstarListProps") if isinstance(lp.get("pornstarListProps"), dict) else {}
        raw = plp.get("pornstars") or []
        pg = plp.get("paginationProps") or {}
        for ps in raw:
            if not isinstance(ps, dict) or ps.get("isBlockedByGeo"):
                continue
            purl = _abs_xh_url(ps.get("pageURL"))
            sub = ps.get("subscriptionModel") or {}
            items.append({
                "name": ps.get("name") or _slug_from_url(purl),
                "slug": ps.get("inurl") or _slug_from_url(purl),
                "url": purl,
                "kind": ps.get("type") or ("pornstar" if kind_plural == "pornstars" else "creator"),
                "avatar_url": _abs_xh_url(ps.get("logoThumbUrl") or ps.get("imageThumbUrl") or ps.get("imageUserAvatarUrl")),
                "preview_thumb": _abs_xh_url(ps.get("imageThumbUrl") or ps.get("logoThumbUrl")),
                "videos_count": ps.get("videoCount") or 0,
                "views_count": ps.get("viewsCount") or 0,
                "moments_count": ps.get("momentsCount") or 0,
                "subscribers_count": sub.get("subscribers") if isinstance(sub, dict) else None,
                "country": ps.get("translatedCountryName") or ps.get("country"),
                "is_verified": bool(ps.get("isVerified")),
            })

    total_pages = int((pg or {}).get("maxPages") or (page + 1 if len(items) >= 20 else page))
    return {
        "ok": True,
        "kind": kind_plural,
        "page": page,
        "total_pages": total_pages,
        "has_more": page < total_pages and len(items) > 0,
        "count": len(items),
        "items": items,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="xHamster JSON bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_search = sub.add_parser("search")
    p_search.add_argument("--query", default="")
    p_search.add_argument("--category", default="")
    p_search.add_argument("--quality", default="720p")
    p_search.add_argument("--sort", default="")
    p_search.add_argument("--vr", action="store_true")
    p_search.add_argument("--full-length", action="store_true")
    p_search.add_argument("--min-duration", default="")
    p_search.add_argument("--date", default="")
    p_search.add_argument("--production", default="")
    p_search.add_argument("--fps", default="")
    p_search.add_argument("--page", type=int, default=1)

    p_vid = sub.add_parser("video")
    p_vid.add_argument("--url", required=True)

    p_prof = sub.add_parser("profile")
    p_prof.add_argument("--url", required=True)
    p_prof.add_argument("--kind", default="auto")
    p_prof.add_argument("--tab", default="videos")
    p_prof.add_argument("--page", type=int, default=1)

    sub.add_parser("categories")

    p_profs = sub.add_parser("profiles")
    p_profs.add_argument("--kind", default="creators")
    p_profs.add_argument("--country", default="")
    p_profs.add_argument("--letter", default="")
    p_profs.add_argument("--page", type=int, default=1)

    return parser


async def _dispatch(args: argparse.Namespace) -> dict[str, Any]:
    client = _make_client()
    if args.cmd == "search":
        return await cmd_search(client, args)
    if args.cmd == "video":
        return await cmd_video(client, args)
    if args.cmd == "profile":
        return await cmd_profile(client, args)
    if args.cmd == "categories":
        return await cmd_categories(client, args)
    if args.cmd == "profiles":
        return await cmd_profiles(client, args)
    raise ValueError(f"Unknown command: {args.cmd}")


def main() -> None:
    parser = _build_parser()
    args = parser.parse_args()
    try:
        payload = asyncio.run(_dispatch(args))
        print(json.dumps(payload, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
