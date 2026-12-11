#!/usr/bin/env python3
"""CLI JSON bridge implementing brian404/pornhub-api (p-api) + enriched metadata & HLS streams."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import html as html_lib
import json
import random
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode, urljoin

# Ensure local .pydeps directory is importable even if invoked outside server.js
_BACKEND_DIR = Path(__file__).resolve().parent.parent
_PYDEPS_DIR = _BACKEND_DIR / ".pydeps"
if _PYDEPS_DIR.is_dir() and str(_PYDEPS_DIR) not in sys.path:
    sys.path.insert(0, str(_PYDEPS_DIR))

from bs4 import BeautifulSoup
from curl_cffi import requests

PH_PRIMARY = "https://www.pornhub.org"
PH_ALT = "https://www.pornhub.com"
CF_WORKER = "https://jtv-proxy.sanjusanjay0444.workers.dev/"
PH_HEADERS = {
    "Cookie": "accessAgeDisclaimerPH=1; cookieConsent=3",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": f"{PH_PRIMARY}/",
}


def _fetch_html(path_or_url: str, timeout: int = 14) -> tuple[str, str]:
    """Fetch Pornhub HTML via curl_cffi (.org then .com, falling back to Cloudflare worker)."""
    if path_or_url.startswith("http"):
        rel = re.sub(r"^https?://(?:www\.)?pornhub\.(?:org|com)", "", path_or_url)
    else:
        rel = path_or_url if path_or_url.startswith("/") else f"/{path_or_url}"

    session = requests.Session(impersonate="chrome")
    candidates = [
        f"{PH_PRIMARY}{rel}",
        f"{PH_ALT}{rel}",
        f"{CF_WORKER}?url={quote(f'{PH_ALT}{rel}', safe='')}",
    ]
    last_err: Exception | None = None
    for target in candidates:
        try:
            resp = session.get(target, headers=PH_HEADERS, timeout=timeout, allow_redirects=True)
            if resp.status_code == 200 and resp.text and len(resp.text) > 2000:
                return resp.text, str(resp.url or target)
        except Exception as exc:
            last_err = exc
            continue
    raise RuntimeError(f"Failed to fetch {rel}: {last_err}")


def _extract_cards(soup: BeautifulSoup, limit: int = 40) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    for li in soup.select("li.pcVideoListItem[data-video-vkey], [data-video-vkey]"):
        vkey = (li.get("data-video-vkey") or "").strip()
        if not vkey or vkey in seen:
            continue
        seen.add(vkey)

        img = li.select_one("img")
        a_title = li.select_one(".title a") or li.select_one("a[title]")
        title = ""
        if a_title:
            title = (a_title.get("title") or a_title.get_text(" ", strip=True) or "").strip()
        if not title and img:
            title = (img.get("alt") or "").strip()
        title = html_lib.unescape(title or f"Video {vkey}")

        thumb = ""
        if img:
            thumb = (
                img.get("data-src")
                or img.get("data-thumb_url")
                or img.get("data-mediumthumb")
                or img.get("src")
                or ""
            ).strip()
        if thumb.startswith("data:image"):
            thumb = ""

        preview_el = li.select_one("[data-mediabook]")
        preview_video = (preview_el.get("data-mediabook") or "").strip() if preview_el else ""

        dur_el = li.select_one(".duration")
        duration = dur_el.get_text(strip=True) if dur_el else ""

        views_el = li.select_one(".views var") or li.select_one(".views")
        views = views_el.get_text(strip=True) if views_el else ""

        author_el = li.select_one(".usernameWrap a")
        uploader = None
        if author_el:
            a_href = (author_el.get("href") or "").strip()
            a_name = author_el.get_text(strip=True)
            if a_name:
                kind = "channel" if "/channels/" in a_href else ("pornstar" if "/pornstar/" in a_href else "model")
                uploader = {
                    "name": a_name,
                    "url": urljoin(PH_PRIMARY, a_href) if a_href else "",
                    "slug": a_href.rstrip("/").split("/")[-1] if a_href else "",
                    "kind": kind,
                }

        is_hd = bool(li.select_one(".hd-thumbnail"))

        items.append({
            "id": vkey,
            "video_id": vkey,
            "title": title,
            "url": f"{PH_PRIMARY}/view_video.php?viewkey={vkey}",
            "embed_url": f"{PH_PRIMARY}/embed/{vkey}",
            "thumbnail": thumb,
            "preview_video": preview_video,
            "duration": duration,
            "views": views,
            "is_hd": is_hd,
            "uploader": uploader,
        })
        if len(items) >= limit:
            break

    # Fallback: plain anchors if layout shifted
    if not items:
        for a in soup.select('a[href*="/view_video.php?viewkey="]'):
            href = a.get("href") or ""
            m = re.search(r"viewkey=([^&]+)", href)
            if not m:
                continue
            vkey = m.group(1)
            if vkey in seen:
                continue
            seen.add(vkey)
            img = a.select_one("img")
            items.append({
                "id": vkey,
                "video_id": vkey,
                "title": (a.get("title") or (img.get("alt") if img else "") or vkey).strip(),
                "url": f"{PH_PRIMARY}/view_video.php?viewkey={vkey}",
                "embed_url": f"{PH_PRIMARY}/embed/{vkey}",
                "thumbnail": (img.get("data-src") or img.get("src") or "") if img else "",
                "preview_video": "",
                "duration": "",
                "views": "",
                "is_hd": False,
                "uploader": None,
            })
            if len(items) >= limit:
                break

    return items


def _has_next_page(soup: BeautifulSoup) -> bool:
    return bool(soup.select_one("li.page_next:not(.disabled) a, a[rel='next']"))


def _get_categories_list() -> list[dict[str, Any]]:
    html, _ = _fetch_html("/categories")
    m = re.search(r"allCategoriesCombined\s*=\s*JSON\.parse\('(.+?)'\);", html)
    cats: list[dict[str, Any]] = []
    if m:
        raw_json = m.group(1).replace(r"\"", '"')
        try:
            data = json.loads(raw_json)
            for row in data:
                if not isinstance(row, dict) or not row.get("name"):
                    continue
                name = str(row["name"]).strip()
                slug = str(row.get("slug") or re.sub(r"\s+", "-", name.lower())).strip()
                cats.append({
                    "id": row.get("id"),
                    "name": name,
                    "slug": slug,
                    "url": urljoin(PH_PRIMARY, str(row.get("url") or f"/video?c={row.get('id')}")),
                    "video_count": row.get("video_count") or 0,
                })
        except Exception:
            pass

    if not cats:
        soup = BeautifulSoup(html, "html.parser")
        seen = set()
        for a in soup.select('a[href*="/video?c="], a[href^="/categories/"]'):
            name = a.get_text(" ", strip=True)
            href = a.get("href") or ""
            cid_m = re.search(r"[?&]c=(\d+)", href)
            slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
            if not name or not slug or slug in seen:
                continue
            seen.add(slug)
            cats.append({
                "id": int(cid_m.group(1)) if cid_m else None,
                "name": name,
                "slug": slug,
                "url": urljoin(PH_PRIMARY, href),
                "video_count": 0,
            })
    return cats


def cmd_trending(args: argparse.Namespace) -> dict[str, Any]:
    page = max(1, int(args.page or 1))
    query = (args.query or "").strip()
    sort = (args.sort or "").strip()
    time_f = (args.time or "").strip()
    hd = bool(args.hd)

    params: dict[str, Any] = {}
    if query:
        params["search"] = query
        if sort:
            params["o"] = sort
        if time_f:
            params["t"] = time_f
        if hd:
            params["hd"] = "1"
        if page > 1:
            params["page"] = str(page)
        path = f"/video/search?{urlencode(params)}"
    else:
        if sort:
            params["o"] = sort
        if time_f:
            params["t"] = time_f
        if hd:
            params["hd"] = "1"
        if page > 1:
            params["page"] = str(page)
        path = f"/video?{urlencode(params)}" if params else "/video"

    html, _ = _fetch_html(path)
    soup = BeautifulSoup(html, "html.parser")
    items = _extract_cards(soup, limit=40)
    return {
        "ok": True,
        "page": page,
        "has_more": _has_next_page(soup),
        "trending": [it["video_id"] for it in items],
        "count": len(items),
        "items": items,
    }


def cmd_random(_args: argparse.Namespace) -> dict[str, Any]:
    html, _ = _fetch_html("/video")
    soup = BeautifulSoup(html, "html.parser")
    items = _extract_cards(soup, limit=40)
    if not items:
        raise RuntimeError("No videos found for random pick")
    pick = random.choice(items)
    return {
        "ok": True,
        "randomVideo": pick["video_id"],
        "item": pick,
    }


def cmd_categories(_args: argparse.Namespace) -> dict[str, Any]:
    cats = _get_categories_list()
    return {
        "ok": True,
        "count": len(cats),
        "categories": cats,
    }


def cmd_category(args: argparse.Namespace) -> dict[str, Any]:
    name = (args.name or "").strip().lower().replace(" ", "-")
    if not name:
        raise ValueError("Category name is required")
    page = max(1, int(args.page or 1))
    sort = (args.sort or "").strip()

    cats = _get_categories_list()
    matched = next(
        (
            c
            for c in cats
            if c["slug"].lower() == name
            or c["name"].lower().replace(" ", "-") == name
            or str(c.get("id")) == name
        ),
        None,
    )
    if matched and matched.get("id"):
        params: dict[str, Any] = {"c": matched["id"]}
        if sort:
            params["o"] = sort
        if page > 1:
            params["page"] = str(page)
        path = f"/video?{urlencode(params)}"
    elif matched and matched.get("url"):
        path = matched["url"]
        if page > 1:
            sep = "&" if "?" in path else "?"
            path = f"{path}{sep}page={page}"
    else:
        path = f"/video/search?search={quote(name)}"
        if page > 1:
            path += f"&page={page}"

    html, _ = _fetch_html(path)
    soup = BeautifulSoup(html, "html.parser")
    items = _extract_cards(soup, limit=40)
    return {
        "ok": True,
        "category": matched["name"] if matched else name,
        "slug": matched["slug"] if matched else name,
        "page": page,
        "has_more": _has_next_page(soup),
        "videos": [it["video_id"] for it in items],
        "count": len(items),
        "items": items,
    }


def cmd_studios(args: argparse.Namespace) -> dict[str, Any]:
    page = max(1, int(args.page or 1))
    path = f"/channels?page={page}" if page > 1 else "/channels"
    html, _ = _fetch_html(path)
    soup = BeautifulSoup(html, "html.parser")

    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    # Try channel cards / wrappers first
    for card in soup.select(".channelsWrapper, li[class*='channel'], .channelListItem, div[class*='channelCard']"):
        a = card.select_one('a[href^="/channels/"]')
        if not a:
            continue
        href = (a.get("href") or "").strip()
        slug = href.strip("/").split("/")[-1]
        if not slug or slug in seen:
            continue
        title = a.get_text(" ", strip=True) or slug.replace("-", " ").title()
        if any(w in title.lower() for w in ("channel rank", "all channels")):
            continue
        seen.add(slug)
        img = card.select_one("img")
        thumb = ""
        if img:
            thumb = (img.get("data-src") or img.get("data-image") or img.get("src") or "").strip()
        items.append({
            "name": title,
            "slug": slug,
            "url": f"{PH_PRIMARY}/channels/{slug}",
            "kind": "channel",
            "avatar_url": thumb,
        })

    # Fallback anchor scan as in studioController.js
    if len(items) < 10:
        for a in soup.select('a[href^="/channels/"]'):
            href = (a.get("href") or "").strip()
            parts = [p for p in href.split("/") if p]
            if len(parts) != 2 or parts[0] != "channels":
                continue
            slug = parts[1]
            name = a.get_text(" ", strip=True)
            if (
                not name
                or len(name) <= 2
                or slug in seen
                or name.isdigit()
                or any(w in name.lower() for w in ("channel", "porn", "video", "rank"))
            ):
                continue
            seen.add(slug)
            img = a.select_one("img") or (a.parent and a.parent.select_one("img"))
            thumb = (img.get("data-src") or img.get("src") or "") if img else ""
            items.append({
                "name": name,
                "slug": slug,
                "url": f"{PH_PRIMARY}/channels/{slug}",
                "kind": "channel",
                "avatar_url": thumb,
            })

    return {
        "ok": True,
        "page": page,
        "has_more": _has_next_page(soup),
        "studios": [it["name"] for it in items],
        "count": len(items),
        "items": items,
    }


def cmd_studio(args: argparse.Namespace) -> dict[str, Any]:
    raw = (args.name or "").strip()
    if not raw:
        raise ValueError("Studio name is required")
    slug = raw.rstrip("/").split("/")[-1].lower().replace(" ", "-")
    page = max(1, int(args.page or 1))
    path = f"/channels/{quote(slug)}/videos?page={page}" if page > 1 else f"/channels/{quote(slug)}/videos"
    try:
        html, _ = _fetch_html(path)
    except Exception:
        html, _ = _fetch_html(f"/channels/{quote(slug)}" + (f"?page={page}" if page > 1 else ""))

    soup = BeautifulSoup(html, "html.parser")
    items = _extract_cards(soup, limit=40)
    h1 = soup.select_one(".title h1, .channelTitle h1, h1")
    avatar = soup.select_one(".avatar img, .logo img, #getAvatar")
    cover = soup.select_one(".cover img, #coverPictureDefault")

    return {
        "ok": True,
        "studio": h1.get_text(strip=True) if h1 else slug,
        "slug": slug,
        "profile": {
            "name": h1.get_text(strip=True) if h1 else slug,
            "kind": "studio",
            "url": f"{PH_PRIMARY}/channels/{slug}",
            "avatar_url": (avatar.get("data-src") or avatar.get("src") or "") if avatar else ((cover.get("src") or "") if cover else ""),
        },
        "page": page,
        "has_more": _has_next_page(soup),
        "videos": [it["video_id"] for it in items],
        "count": len(items),
        "items": items,
    }


def cmd_pornstars(args: argparse.Namespace) -> dict[str, Any]:
    page = max(1, int(args.page or 1))
    path = f"/pornstars?page={page}" if page > 1 else "/pornstars"
    html, _ = _fetch_html(path)
    soup = BeautifulSoup(html, "html.parser")

    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    for li in soup.select(".performerCard, .pornstarCard, li.modelLi"):
        links = li.select('a[href^="/pornstar/"], a[href^="/model/"]')
        a = (
            li.select_one("a.performerName")
            or li.select_one(".pornstarName a")
            or next((x for x in links if x.get_text(" ", strip=True) and not x.get_text(" ", strip=True).isdigit()), None)
            or (links[0] if links else None)
        )
        if not a:
            continue
        href = (a.get("href") or "").strip()
        slug = href.strip("/").split("/")[-1]
        if not slug or slug in seen:
            continue
        name = a.get_text(" ", strip=True)
        img = li.select_one("img")
        if (not name or name.isdigit()) and img:
            name = (img.get("alt") or "").strip()
        if (not name or name.isdigit()):
            name = (a.get("alt") or a.get("title") or slug.replace("-", " ").title()).strip()
        if not name or name.isdigit():
            continue
        seen.add(slug)

        avatar = ""
        if img:
            avatar = (img.get("data-image") or img.get("data-src") or img.get("src") or "").strip()
        stats_el = li.select_one(".videosViewsCount, .performerVideosViews")
        stats_txt = stats_el.get_text(" ", strip=True) if stats_el else ""
        v_m = re.search(r"([\d,.]+[KMB]?)\s+Videos?", stats_txt, re.I)
        vw_m = re.search(r"([\d,.]+[KMB]?)\s+Views?", stats_txt, re.I)

        items.append({
            "name": name,
            "slug": slug,
            "url": urljoin(PH_PRIMARY, href),
            "kind": "model" if "/model/" in href else "pornstar",
            "avatar_url": avatar,
            "is_verified": bool(li.select_one(".verified-icon")),
            "videos_count": v_m.group(1) if v_m else "",
            "views_count": vw_m.group(1) if vw_m else "",
        })

    return {
        "ok": True,
        "page": page,
        "has_more": _has_next_page(soup),
        "topPornstars": [it["name"] for it in items],
        "count": len(items),
        "items": items,
    }


def cmd_pornstar(args: argparse.Namespace) -> dict[str, Any]:
    raw = (args.name or "").strip()
    if not raw:
        raise ValueError("Pornstar name or slug is required")
    kind = "model" if "/model/" in raw else "pornstar"
    slug = raw.rstrip("/").split("/")[-1].lower().replace(" ", "-")
    page = max(1, int(args.page or 1))

    html = ""
    final_u = ""
    tried_paths = [
        f"/{kind}/{quote(slug)}/videos?page={page}" if page > 1 else f"/{kind}/{quote(slug)}/videos",
        f"/{kind}/{quote(slug)}" + (f"?page={page}" if page > 1 else ""),
        f"/model/{quote(slug)}/videos?page={page}" if page > 1 else f"/model/{quote(slug)}/videos",
        f"/model/{quote(slug)}" + (f"?page={page}" if page > 1 else ""),
    ]
    for p in tried_paths:
        try:
            cand_html, cand_url = _fetch_html(p)
            cand_soup = BeautifulSoup(cand_html, "html.parser")
            canon = (cand_soup.select_one('link[rel="canonical"]') or {}).get("href", "")
            cand_h1 = cand_soup.select_one(".nameSubscribe h1, .name h1, .title h1, h1")
            cand_h1_txt = cand_h1.get_text(" ", strip=True).lower() if cand_h1 else ""
            # Pornhub redirects missing /pornstar/<slug> URLs back to /pornstars directory
            if "top trending pornstars" in cand_h1_txt or canon.rstrip("/").endswith("/pornstars"):
                continue
            if slug in cand_url.lower() or slug in canon.lower() or slug.replace("-", " ") in cand_h1_txt:
                html = cand_html
                final_u = canon or cand_url
                if "/model/" in final_u or "/model/" in p:
                    kind = "model"
                else:
                    kind = "pornstar"
                break
        except Exception:
            continue

    if not html:
        raise RuntimeError(f"Profile '{slug}' not found")

    soup = BeautifulSoup(html, "html.parser")
    items = _extract_cards(soup, limit=40)
    h1 = soup.select_one(".nameSubscribe h1, .name h1, .title h1, h1")
    avatar = soup.select_one("img#getAvatar, .avatar img, .profileUserThumb img")

    return {
        "ok": True,
        "pornstar": h1.get_text(strip=True) if h1 else slug,
        "slug": slug,
        "profile": {
            "name": h1.get_text(strip=True) if h1 else slug,
            "kind": kind,
            "url": final_u or f"{PH_PRIMARY}/{kind}/{slug}",
            "avatar_url": (avatar.get("data-src") or avatar.get("src") or "") if avatar else "",
        },
        "page": page,
        "has_more": _has_next_page(soup),
        "results": [it["video_id"] for it in items],
        "count": len(items),
        "items": items,
    }


def _parse_ph_variants(master_url: str, fallback_q_num: int = 0) -> list[dict[str, Any]]:
    """Fetch a Pornhub HLS master playlist and resolve its media playlist variant URL(s)."""
    session = requests.Session(impersonate="chrome")
    targets = [
        master_url,
        f"{CF_WORKER}?url={quote(master_url, safe='')}&ref={quote(f'{PH_PRIMARY}/', safe='')}",
    ]
    text = ""
    base_url = master_url
    for target in targets:
        try:
            resp = session.get(target, headers=PH_HEADERS, timeout=6, allow_redirects=True)
            if resp.status_code == 200 and resp.text and "#EXTM3U" in resp.text:
                text = resp.text
                # If fetched via CF worker, unwrap base URL so variant URLs stay direct CDN links
                if target.startswith(CF_WORKER):
                    base_url = master_url
                else:
                    base_url = str(resp.url or master_url)
                break
        except Exception:
            continue
    if not text:
        return []

    variants: list[dict[str, Any]] = []
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    for idx, line in enumerate(lines):
        if not line.startswith("#EXT-X-STREAM-INF:"):
            continue
        if idx + 1 >= len(lines):
            break
        uri = lines[idx + 1]
        if not uri or uri.startswith("#"):
            continue
        # If worker-rewritten, unwrap original CDN URL if present
        if uri.startswith(CF_WORKER) and "url=" in uri:
            from urllib.parse import parse_qs, urlsplit
            qs = parse_qs(urlsplit(uri).query)
            if qs.get("url"):
                uri = qs["url"][0]
        abs_uri = uri if re.match(r"^https?://", uri, re.I) else urljoin(base_url, uri)

        attrs = line[len("#EXT-X-STREAM-INF:"):]
        bw_m = re.search(r"BANDWIDTH=(\d+)", attrs)
        res_m = re.search(r"RESOLUTION=(\d+x(\d+))", attrs)
        codecs_m = re.search(r'CODECS="([^"]+)"', attrs)
        height = int(res_m.group(2)) if res_m else fallback_q_num
        bw = int(bw_m.group(1)) if bw_m else (max(height, 240) * 3500)
        variants.append({
            "quality": f"{height}p" if height else "Auto",
            "quality_num": height,
            "bandwidth": bw,
            "resolution": res_m.group(1) if res_m else "",
            "codecs": codecs_m.group(1) if codecs_m else "",
            "url": abs_uri,
        })
    return variants


def cmd_video(args: argparse.Namespace) -> dict[str, Any]:
    raw_id = (args.id or "").strip()
    if "viewkey=" in raw_id:
        m = re.search(r"viewkey=([^&]+)", raw_id)
        video_id = m.group(1) if m else raw_id
    else:
        video_id = raw_id
    if not video_id:
        raise ValueError("Video ID is required")

    url = f"{PH_PRIMARY}/view_video.php?viewkey={quote(video_id)}"
    html, _ = _fetch_html(f"/view_video.php?viewkey={quote(video_id)}")
    soup = BeautifulSoup(html, "html.parser")

    flashvars: dict[str, Any] = {}
    fv_m = re.search(r"var\s+flashvars_\d+\s*=\s*(\{)", html)
    if fv_m:
        try:
            decoded, _ = json.JSONDecoder().raw_decode(html, fv_m.start(1))
            if isinstance(decoded, dict):
                flashvars = decoded
        except Exception:
            flashvars = {}
    if not flashvars:
        md_m = re.search(r'"mediaDefinitions"\s*:\s*(\[)', html)
        if md_m:
            try:
                decoded_md, _ = json.JSONDecoder().raw_decode(html, md_m.start(1))
                if isinstance(decoded_md, list):
                    flashvars["mediaDefinitions"] = decoded_md
            except Exception:
                pass

    title = (
        flashvars.get("video_title")
        or (soup.select_one('meta[property="og:title"]') or {}).get("content")
        or (soup.select_one("h1.title span, h1") and soup.select_one("h1.title span, h1").get_text(strip=True))
        or f"Video ({video_id})"
    )
    title = html_lib.unescape(str(title).strip())

    thumbnail = (
        flashvars.get("image_url")
        or (soup.select_one('meta[property="og:image"]') or {}).get("content")
        or ""
    )

    dur_sec = flashvars.get("video_duration")
    length_str = ""
    if isinstance(dur_sec, (int, float)) and dur_sec > 0:
        d_i = int(dur_sec)
        mins, rem = divmod(d_i, 60)
        hrs, mins = divmod(mins, 60)
        length_str = f"{hrs}:{mins:02d}:{rem:02d}" if hrs else f"{mins}:{rem:02d}"
    if not length_str:
        dur_el = soup.select_one(".video-info-row .duration, .duration")
        length_str = dur_el.get_text(strip=True) if dur_el else ""

    media_defs = flashvars.get("mediaDefinitions") or []
    hls_streams: list[dict[str, Any]] = []
    mp4_streams: list[dict[str, Any]] = []
    seen_hls_urls: set[str] = set()
    for d in media_defs:
        if not isinstance(d, dict) or not d.get("videoUrl"):
            continue
        vurl = str(d["videoUrl"]).strip()
        fmt = str(d.get("format") or "").lower()
        raw_q = d.get("quality") if d.get("quality") is not None else d.get("height")
        if isinstance(raw_q, list):
            nums = [int(re.sub(r"\D", "", str(x)) or 0) for x in raw_q]
            q_num = max(nums) if nums else 0
            q_label = "Auto"
            is_adaptive = True
        else:
            q_str = str(raw_q or "").strip()
            q_num = int(re.sub(r"\D", "", q_str) or 0)
            q_label = f"{q_num}p" if q_num and q_str.isdigit() else (q_str or "Auto")
            is_adaptive = q_label.lower() == "auto"

        if fmt == "hls":
            if vurl in seen_hls_urls:
                continue
            seen_hls_urls.add(vurl)
            hls_streams.append({
                "quality": q_label,
                "quality_num": q_num,
                "format": "hls",
                "adaptive": is_adaptive,
                "url": vurl,
            })
        elif fmt == "mp4" and ".mp4" in vurl.lower():
            mp4_streams.append({
                "quality": q_label,
                "quality_num": q_num,
                "format": "mp4",
                "url": vurl,
            })

    # Adaptive Auto entry first if provided, otherwise descending quality
    hls_streams.sort(key=lambda x: (bool(x.get("adaptive")), x["quality_num"]), reverse=True)
    mp4_streams.sort(key=lambda x: x["quality_num"], reverse=True)

    # Resolve inner variant media playlists so the backend can serve ONE adaptive
    # master playlist (.m3u8) combining 1080p/720p/480p/240p for smooth ABR playback.
    adaptive_variants: list[dict[str, Any]] = []
    discrete_hls = [s for s in hls_streams if not s.get("adaptive")][:6]
    probe_targets = [s for s in hls_streams if s.get("adaptive")][:1] or discrete_hls
    if probe_targets:
        with ThreadPoolExecutor(max_workers=min(4, len(probe_targets))) as pool:
            futs = [pool.submit(_parse_ph_variants, s["url"], s["quality_num"]) for s in probe_targets]
            seen_var_q: set[int] = set()
            for s, fut in zip(probe_targets, futs):
                try:
                    found_vars = fut.result(timeout=7)
                except Exception:
                    found_vars = []
                if len(found_vars) > 1:
                    s["adaptive"] = True
                for v in found_vars:
                    qn = int(v.get("quality_num") or 0)
                    if qn and qn in seen_var_q:
                        continue
                    if qn:
                        seen_var_q.add(qn)
                    adaptive_variants.append(v)
    adaptive_variants.sort(key=lambda x: (x.get("quality_num") or 0, x.get("bandwidth") or 0), reverse=True)

    media_urls = hls_streams + mp4_streams

    views_el = soup.select_one(".views .count")
    rating_el = soup.select_one(".votesUp .count, .ratingInfo .percent")
    author_el = soup.select_one(".usernameBadgesWrapper a, .video-detailed-info .usernameWrap a")
    uploader = None
    if author_el:
        a_href = (author_el.get("href") or "").strip()
        a_name = author_el.get_text(strip=True)
        if a_name:
            uploader = {
                "name": a_name,
                "url": urljoin(PH_PRIMARY, a_href),
                "slug": a_href.rstrip("/").split("/")[-1],
                "kind": "channel" if "/channels/" in a_href else ("pornstar" if "/pornstar/" in a_href else "model"),
            }

    pornstars = []
    for pa in soup.select(".pornstarsWrapper a.pstar-list-btn"):
        phref = (pa.get("href") or "").strip()
        pname = pa.get_text(strip=True)
        if pname and "/pornstar/" in phref:
            pornstars.append({
                "name": pname,
                "slug": phref.rstrip("/").split("/")[-1],
                "url": urljoin(PH_PRIMARY, phref),
                "kind": "pornstar",
            })

    categories = []
    for ca in soup.select(".categoriesWrapper a"):
        chref = (ca.get("href") or "").strip()
        cname = ca.get_text(strip=True)
        if cname and not cname.startswith("+"):
            categories.append({
                "name": cname,
                "slug": re.sub(r"[^a-z0-9]+", "-", cname.lower()).strip("-"),
                "url": urljoin(PH_PRIMARY, chref),
            })

    tags = [ta.get_text(strip=True) for ta in soup.select(".tagsWrapper a") if ta.get_text(strip=True)]
    related = _extract_cards(soup, limit=16)
    related = [r for r in related if r["video_id"] != video_id][:12]

    best_hls = hls_streams[0]["url"] if hls_streams else ""

    return {
        "ok": True,
        "video_id": video_id,
        "title": title,
        "url": url,
        "embed_url": f"{PH_PRIMARY}/embed/{video_id}",
        "length": length_str or "Unknown",
        "duration": int(dur_sec) if isinstance(dur_sec, (int, float)) else None,
        "thumbnail": thumbnail,
        "views": views_el.get_text(strip=True) if views_el else "",
        "rating": rating_el.get_text(strip=True) if rating_el else "",
        "uploader": uploader,
        "pornstars": pornstars,
        "categories": categories,
        "tags": tags,
        "m3u8_url": best_hls,
        "media_urls": media_urls,
        "adaptive_variants": adaptive_variants,
        "related": related,
    }


def _fmt_shortie_duration(seconds: Any) -> tuple[str, int]:
    try:
        sec = max(0, int(float(seconds or 0)))
    except Exception:
        return "", 0
    if sec <= 0:
        return "", 0
    mins, rem = divmod(sec, 60)
    hrs, mins = divmod(mins, 60)
    if hrs:
        return f"{hrs}:{mins:02d}:{rem:02d}", sec
    return f"{mins}:{rem:02d}", sec


def _normalize_shortie(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    vkey = str(raw.get("vkey") or "").strip()
    if not vkey or str(raw.get("type") or "").lower() == "ad":
        return None

    hls_streams: list[dict[str, Any]] = []
    seen_q: set[str] = set()
    for d in raw.get("mediaDefinitions") or []:
        if not isinstance(d, dict) or not d.get("videoUrl"):
            continue
        fmt = str(d.get("format") or "").lower()
        vurl = str(d["videoUrl"]).strip()
        if fmt != "hls" or ".m3u8" not in vurl:
            continue
        q = str(d.get("quality") or d.get("height") or "").strip()
        q_num = int(re.sub(r"\D", "", q) or 0) if q else 0
        q_label = f"{q}p" if q and not q.endswith("p") and q.isdigit() else (q or "Auto")
        if q_label in seen_q:
            continue
        seen_q.add(q_label)
        hls_streams.append({
            "quality": q_label,
            "quality_num": q_num,
            "width": int(d.get("width") or 0),
            "height": int(d.get("height") or 0),
            "format": "hls",
            "url": vurl,
        })

    if not hls_streams:
        return None

    hls_streams.sort(key=lambda x: x["quality_num"], reverse=True)
    # Prefer 1080p/720p portrait stream as primary
    best_hls = hls_streams[0]["url"]

    ttw = raw.get("trackingTimeWatched") if isinstance(raw.get("trackingTimeWatched"), dict) else {}
    dur_str, dur_sec = _fmt_shortie_duration(ttw.get("video_duration"))

    title = html_lib.unescape(str(raw.get("videoTitle") or vkey)).strip()
    creator = html_lib.unescape(str(raw.get("name") or "")).strip()
    badges = raw.get("badges") if isinstance(raw.get("badges"), dict) else {}

    return {
        "id": vkey,
        "video_id": str(raw.get("videoId") or vkey),
        "vkey": vkey,
        "title": title,
        "thumbnail": str(raw.get("largePreviewUrl") or raw.get("imageUrl") or "").strip(),
        "poster": str(raw.get("imageUrl") or raw.get("largePreviewUrl") or "").strip(),
        "avatar": str(raw.get("avatar") or "").strip(),
        "creator": creator,
        "profile_url": str(raw.get("profileUrl") or "").strip(),
        "entity_type": str(raw.get("entityType") or "").strip(),
        "entity_id": str(raw.get("entityId") or "").strip(),
        "badges": {
            "verified": bool(badges.get("verified")),
            "premium": bool(badges.get("premium")),
            "award": bool(badges.get("award")),
        },
        "likes": str(raw.get("likeInfo") or ""),
        "like_count": int(raw.get("likeNumber") or 0),
        "favorites": str(raw.get("favoriteInfo") or ""),
        "comments": int(raw.get("commentCount") or 0),
        "duration": dur_str,
        "duration_sec": dur_sec,
        "is_hd": bool(raw.get("isHD")),
        "url": str(raw.get("linkUrl") or f"{PH_PRIMARY}/view_video.php?viewkey={vkey}"),
        "shortie_url": str(raw.get("shortieUrl") or raw.get("uniqueUrl") or f"{PH_PRIMARY}/shorties/{vkey}"),
        "m3u8_url": best_hls,
        "media_urls": hls_streams,
    }


def _shorties_session(saved_cookies: dict[str, Any] | None = None) -> requests.Session:
    session = requests.Session(impersonate="chrome")
    if isinstance(saved_cookies, dict):
        for k, v in saved_cookies.items():
            if k and v is not None:
                session.cookies.set(str(k), str(v))
    return session


def _extract_shorties_bootstrap(html: str) -> dict[str, Any]:
    tok_m = re.search(r'id="shorties"[^>]*data-token="([^"]+)"', html) or re.search(r'data-token="([^"]{24,})"', html)
    token = tok_m.group(1).strip() if tok_m else ""
    seed_m = re.search(r'\bddSeed\s*=\s*["\']?([0-9]+)', html)
    off_m = re.search(r'\bddOffset\s*=\s*["\']?([0-9]+)', html)

    videos: list[Any] = []
    marker = "JSON_SHORTIES = insertAfterNthPosition("
    pos = html.find(marker)
    if pos != -1:
        arr_start = html.find("[", pos + len(marker))
        if arr_start != -1:
            try:
                parsed, _ = json.JSONDecoder().raw_decode(html, arr_start)
                if isinstance(parsed, list):
                    videos = parsed
            except Exception:
                pass

    return {
        "token": token,
        "seed": seed_m.group(1) if seed_m else "",
        "offset": off_m.group(1) if off_m else "0",
        "videos": videos,
    }


def _bootstrap_shorties(session: requests.Session, orientation: str = "straight", vkey: str = "") -> dict[str, Any]:
    prefix = "/gay/shorties" if orientation == "gay" else "/shorties"
    rel = f"{prefix}/{quote(vkey)}" if vkey else prefix
    last_err: Exception | None = None
    for base in (PH_PRIMARY, PH_ALT):
        try:
            resp = session.get(f"{base}{rel}", headers=PH_HEADERS, timeout=15, allow_redirects=True)
            if resp.status_code == 200 and resp.text and "JSON_SHORTIES" in resp.text:
                boot = _extract_shorties_bootstrap(resp.text)
                if boot["token"]:
                    boot["base_url"] = base
                    return boot
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"Failed to bootstrap Pornhub Shorties: {last_err}")


def _shorties_json_request(
    session: requests.Session,
    base: str,
    path_and_query: str,
    token: str,
    method: str = "GET",
    body: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], str]:
    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "X-Request-Token": token,
        "Referer": f"{base}/shorties",
        "Origin": base,
    }
    url = f"{base}{path_and_query}"
    if method == "POST":
        resp = session.post(url, headers=headers, json=body or {}, timeout=14)
    else:
        resp = session.get(url, headers=headers, timeout=14)

    if resp.status_code == 403:
        tok_resp = session.post(
            f"{base}/shorties/token",
            headers={"Accept": "application/json", "Referer": f"{base}/shorties", "Origin": base},
            timeout=10,
        )
        if tok_resp.status_code == 200:
            new_tok = (tok_resp.json() or {}).get("token")
            if new_tok:
                token = str(new_tok)
                headers["X-Request-Token"] = token
                if method == "GET":
                    url = re.sub(r"([?&]token=)[^&]*", rf"\g<1>{quote(token)}", url)
                    resp = session.get(url, headers=headers, timeout=14)
                else:
                    if isinstance(body, dict) and "token" in body:
                        body = {**body, "token": token}
                    resp = session.post(url, headers=headers, json=body or {}, timeout=14)

    if resp.status_code != 200:
        raise RuntimeError(f"Shorties API returned HTTP {resp.status_code}")
    return resp.json() or {}, token


def _export_cookies(session: requests.Session) -> dict[str, str]:
    try:
        return {str(k): str(v) for k, v in session.cookies.items()}
    except Exception:
        return {}


def cmd_shorties(args: argparse.Namespace) -> dict[str, Any]:
    orientation = "gay" if str(args.orientation or "").lower() == "gay" else "straight"
    batches = max(1, min(6, int(args.batches or 3)))
    state: dict[str, Any] = {}
    if getattr(args, "state", ""):
        try:
            state = json.loads(args.state) or {}
        except Exception:
            state = {}

    session = _shorties_session(state.get("cookies"))
    items: list[dict[str, Any]] = []
    seen_vkeys: set[str] = set()

    def _add_raw(raw_list: list[Any]) -> None:
        for raw in raw_list or []:
            norm = _normalize_shortie(raw)
            if norm and norm["vkey"] not in seen_vkeys:
                seen_vkeys.add(norm["vkey"])
                items.append(norm)

    if state.get("token"):
        base = str(state.get("base_url") or PH_PRIMARY)
        token = str(state["token"])
        seed = str(state.get("seed") or "")
        offset = str(state.get("offset") or "0")
        remaining = batches
    else:
        boot = _bootstrap_shorties(session, orientation)
        base = boot["base_url"]
        token = boot["token"]
        seed = boot["seed"]
        offset = boot["offset"]
        _add_raw(boot["videos"])
        remaining = max(0, batches - 1)

    for _ in range(remaining):
        params: dict[str, str] = {
            "token": token,
            "offset": str(offset or "0"),
            "orientation": orientation,
        }
        if seed:
            params["seed"] = str(seed)
        try:
            data, token = _shorties_json_request(session, base, f"/shorties/get?{urlencode(params)}", token)
        except Exception:
            # Session expired -> re-bootstrap seamlessly once
            boot = _bootstrap_shorties(session, orientation)
            base, token, seed, offset = boot["base_url"], boot["token"], boot["seed"], boot["offset"]
            _add_raw(boot["videos"])
            break
        if data.get("seed"):
            seed = str(data["seed"])
        if data.get("offset") is not None:
            offset = str(data["offset"])
        _add_raw(data.get("videos") or [])

    return {
        "ok": True,
        "orientation": orientation,
        "count": len(items),
        "has_more": len(items) > 0,
        "items": items,
        "session_state": {
            "base_url": base,
            "token": token,
            "seed": seed,
            "offset": offset,
            "cookies": _export_cookies(session),
        },
    }


def cmd_shorties_tag(args: argparse.Namespace) -> dict[str, Any]:
    orientation = "gay" if str(args.orientation or "").lower() == "gay" else "straight"
    raw_slug = re.sub(r"[^a-zA-Z0-9\s_-]+", "", str(args.slug or "")).strip().lower()
    slug = re.sub(r"[\s_]+", "-", raw_slug).strip("-")
    if not slug:
        raise ValueError("Tag or category slug required")
    kind = "tag" if str(args.kind or "").lower() == "tag" else "category"

    state: dict[str, Any] = {}
    if getattr(args, "state", ""):
        try:
            state = json.loads(args.state) or {}
        except Exception:
            state = {}

    session = _shorties_session(state.get("cookies"))
    if state.get("token"):
        base = str(state.get("base_url") or PH_PRIMARY)
        token = str(state["token"])
        seed = str(state.get("seed") or "")
        offset = str(state.get("offset") or "0")
    else:
        boot = _bootstrap_shorties(session, orientation)
        base = boot["base_url"]
        token = boot["token"]
        seed = ""
        offset = "0"

    def _query(use_kind: str) -> dict[str, Any]:
        nonlocal token
        params = {
            "orientation": orientation,
            "offset": str(offset or "0"),
            "type": use_kind,
            "token": token,
        }
        if seed:
            params["seed"] = str(seed)
        data, token = _shorties_json_request(
            session, base, f"/shorties/tag/{quote(slug)}?{urlencode(params)}", token
        )
        return data

    data = _query(kind)
    raw_videos = data.get("shortiesWatchPageData") or []
    if not raw_videos and not state.get("token") and kind == "category":
        data = _query("tag")
        raw_videos = data.get("shortiesWatchPageData") or []
        if raw_videos:
            kind = "tag"

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_videos:
        norm = _normalize_shortie(raw)
        if norm and norm["vkey"] not in seen:
            seen.add(norm["vkey"])
            items.append(norm)

    next_seed = str(data.get("seed") or seed or "")
    next_offset = str(data.get("offset") if data.get("offset") is not None else offset)
    total_count = int(data.get("totalCount") or 0)

    return {
        "ok": True,
        "slug": slug,
        "kind": kind,
        "tag_name": str(data.get("tagName") or slug).strip(),
        "orientation": orientation,
        "total_count": total_count,
        "count": len(items),
        "has_more": len(items) > 0 and (total_count == 0 or int(next_offset or 0) < total_count),
        "items": items,
        "session_state": {
            "base_url": base,
            "token": token,
            "seed": next_seed,
            "offset": next_offset,
            "cookies": _export_cookies(session),
        },
    }


def cmd_shorties_video(args: argparse.Namespace) -> dict[str, Any]:
    vkey = re.sub(r"[^a-zA-Z0-9_-]", "", str(args.vkey or "").strip())
    if not vkey:
        raise ValueError("Shortie vkey required")
    orientation = "gay" if str(args.orientation or "").lower() == "gay" else "straight"
    session = _shorties_session()
    boot = _bootstrap_shorties(session, orientation, vkey=vkey)
    for raw in boot.get("videos") or []:
        norm = _normalize_shortie(raw)
        if norm and norm["vkey"] == vkey:
            return {"ok": True, "video": norm}
    data, _ = _shorties_json_request(
        session, boot["base_url"], "/shorties/getVideo", boot["token"],
        method="POST", body={"token": boot["token"], "vkey": vkey},
    )
    norm = _normalize_shortie(data)
    if not norm:
        raise RuntimeError(f"Shortie {vkey} not playable")
    return {"ok": True, "video": norm}


def cmd_shorties_profile(args: argparse.Namespace) -> dict[str, Any]:
    entity_id = re.sub(r"[^0-9]", "", str(args.entity_id or "").strip())
    entity_type = re.sub(r"[^a-zA-Z0-9_-]", "", str(args.entity_type or "Mpp").strip()) or "Mpp"
    if not entity_id:
        raise ValueError("entity_id required")
    session = _shorties_session()
    boot = _bootstrap_shorties(session, "straight")
    data, _ = _shorties_json_request(
        session, boot["base_url"], "/shorties/userProfile", boot["token"],
        method="POST", body={"id": int(entity_id), "type": entity_type, "token": boot["token"]},
    )
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in data.get("videoList") or []:
        if not isinstance(raw, dict):
            continue
        link = str(raw.get("link") or "").strip()
        m = re.search(r"/shorties/([a-zA-Z0-9]+)", link)
        vkey = m.group(1) if m else str(raw.get("vkey") or "").strip()
        if not vkey or vkey in seen:
            continue
        seen.add(vkey)
        items.append({
            "id": vkey,
            "vkey": vkey,
            "title": html_lib.unescape(str(raw.get("title") or vkey)).strip(),
            "thumbnail": str(raw.get("imageUrl") or "").strip(),
            "duration": str(raw.get("duration") or "").strip(),
            "shortie_url": link or f"{PH_PRIMARY}/shorties/{vkey}",
        })
    return {
        "ok": True,
        "entity_id": entity_id,
        "entity_type": str(data.get("entityType") or entity_type),
        "subscribers": str(data.get("subscribersNumber") or ""),
        "video_count": str(data.get("videoCount") or ""),
        "items": items,
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Pornhub JSON bridge (p-api)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_tr = sub.add_parser("trending")
    p_tr.add_argument("--query", default="")
    p_tr.add_argument("--sort", default="")
    p_tr.add_argument("--time", default="")
    p_tr.add_argument("--hd", action="store_true")
    p_tr.add_argument("--page", type=int, default=1)

    sub.add_parser("random")
    sub.add_parser("categories")

    p_cat = sub.add_parser("category")
    p_cat.add_argument("--name", required=True)
    p_cat.add_argument("--sort", default="")
    p_cat.add_argument("--page", type=int, default=1)

    p_sts = sub.add_parser("studios")
    p_sts.add_argument("--page", type=int, default=1)

    p_st = sub.add_parser("studio")
    p_st.add_argument("--name", required=True)
    p_st.add_argument("--page", type=int, default=1)

    p_pss = sub.add_parser("pornstars")
    p_pss.add_argument("--page", type=int, default=1)

    p_ps = sub.add_parser("pornstar")
    p_ps.add_argument("--name", required=True)
    p_ps.add_argument("--page", type=int, default=1)

    p_vid = sub.add_parser("video")
    p_vid.add_argument("--id", required=True)

    p_sh = sub.add_parser("shorties")
    p_sh.add_argument("--orientation", default="straight")
    p_sh.add_argument("--batches", type=int, default=3)
    p_sh.add_argument("--state", default="")

    p_sht = sub.add_parser("shorties-tag")
    p_sht.add_argument("--slug", required=True)
    p_sht.add_argument("--kind", default="category")
    p_sht.add_argument("--orientation", default="straight")
    p_sht.add_argument("--state", default="")

    p_shv = sub.add_parser("shorties-video")
    p_shv.add_argument("--vkey", required=True)
    p_shv.add_argument("--orientation", default="straight")

    p_shp = sub.add_parser("shorties-profile")
    p_shp.add_argument("--entity-id", required=True)
    p_shp.add_argument("--entity-type", default="Mpp")

    return parser


def main() -> None:
    parser = _build_parser()
    args = parser.parse_args()
    try:
        dispatch = {
            "trending": cmd_trending,
            "random": cmd_random,
            "categories": cmd_categories,
            "category": cmd_category,
            "studios": cmd_studios,
            "studio": cmd_studio,
            "pornstars": cmd_pornstars,
            "pornstar": cmd_pornstar,
            "video": cmd_video,
            "shorties": cmd_shorties,
            "shorties-tag": cmd_shorties_tag,
            "shorties-video": cmd_shorties_video,
            "shorties-profile": cmd_shorties_profile,
        }
        payload = dispatch[args.cmd](args)
        print(json.dumps(payload, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
