#!/usr/bin/env python3
"""DropMMS forum scraper & topic iframe extractor for 18+ feed."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode, urljoin, urlsplit

_BACKEND_DIR = Path(__file__).resolve().parent.parent
_PYDEPS_DIR = _BACKEND_DIR / ".pydeps"
if _PYDEPS_DIR.is_dir() and str(_PYDEPS_DIR) not in sys.path:
    sys.path.insert(0, str(_PYDEPS_DIR))

from bs4 import BeautifulSoup
from curl_cffi import requests

BASE_HOSTS = ("https://dropmms.com", "https://dropmms.net")

FORUMS: list[dict[str, str]] = [
    {"slug": "2-desi-new-videoz-hd-sd", "node": "2", "label": "Desi New Videos"},
    {"slug": "4-desi-new-semi-nude-masked-no-face-videos-pics", "node": "4", "label": "Desi Semi-Nude"},
    {"slug": "5-overseas-desi-videos-pics", "node": "5", "label": "Overseas Desi"},
    {"slug": "6-desi-models-webcam-girls-lust-web-movies-here", "node": "6", "label": "Desi Models"},
    {"slug": "21-live-streams-tango-instagram-onlyfans", "node": "21", "label": "Live Tango / IG"},
    {"slug": "31-desi-old-videos-hd-sd", "node": "31", "label": "Desi Old Videos"},
    {"slug": "20-onlyfans-exclusive-leaks", "node": "20", "label": "OnlyFans Leaks"},
    {"slug": "28-lesbian-porn-videos-section", "node": "28", "label": "Lesbian Videos"},
]
FORUM_BY_SLUG = {f["slug"]: f for f in FORUMS}
DEFAULT_FORUM = "2-desi-new-videoz-hd-sd"

SORTS = {
    "last_post": ("last_post", "desc"),
    "start_date": ("start_date", "desc"),
    "views": ("views", "desc"),
    "posts": ("posts", "desc"),
}

IGNORED_HOSTS = {
    "upfiles.com",
    "cloudfam.io",
    "torupload.com",
    "d.torupload.com",
    "myupload.us",
    "frdl.io",
    "mega.nz",
    "gofile.io",
    "mediafire.com",
    "pixeldrain.com",
    "workupload.com",
    "imagetwist.com",
    "imagehaha.com",
    "pixhost.to",
    "imx.to",
    "imgur.com",
    "twitter.com",
    "x.com",
    "facebook.com",
    "www.facebook.com",
    "reddit.com",
    "www.reddit.com",
    "linkedin.com",
    "www.linkedin.com",
    "pinterest.com",
    "t.me",
    "dropmms.com",
    "dropmms.net",
}


def normalize_embed(raw_url: str) -> dict[str, str] | None:
    """Convert a video-host watch URL into its embeddable iframe URL."""
    s = str(raw_url or "").strip()
    if not s or not re.match(r"^https?://", s, re.I):
        return None
    try:
        parsed = urlsplit(s)
    except Exception:
        return None

    host = parsed.hostname.lower() if parsed.hostname else ""
    if not host:
        return None
    bare = host[4:] if host.startswith("www.") else host
    if bare in IGNORED_HOSTS or any(bare.endswith("." + d) for d in IGNORED_HOSTS):
        return None

    path = parsed.path or "/"

    # lplaygo.com / luplaylu.com -> https://lplaygo.com/e/<id>
    if bare in ("lplaygo.com", "luplaylu.com"):
        m = re.match(r"^/(?:e/|v/)?([a-z0-9]{6,})(?:\.html)?/?$", path, re.I)
        if not m:
            return None
        return {
            "host": "lplaygo",
            "hostLabel": "LPlayGo",
            "embedUrl": f"https://lplaygo.com/e/{m.group(1)}",
            "originalUrl": s,
        }

    # vidara.to / pioqthn.com -> https://vidara.to/e/<id>
    if bare in ("vidara.to", "pioqthn.com"):
        m = re.match(r"^/(?:v|e)/([a-z0-9_-]{6,})/?", path, re.I)
        if not m:
            return None
        return {
            "host": "vidara",
            "hostLabel": "Vidara",
            "embedUrl": f"https://vidara.to/e/{m.group(1)}",
            "originalUrl": s,
        }

    # streamfiles.net / streamfile.net -> https://streamfiles.net/e/<id>.html
    if bare in ("streamfiles.net", "streamfile.net"):
        m = re.match(r"^/(?:e/|embed-)?([a-z0-9]{6,})(?:\.html)?/?$", path, re.I)
        if not m:
            return None
        return {
            "host": "streamfiles",
            "hostLabel": "StreamFiles",
            "embedUrl": f"https://streamfiles.net/e/{m.group(1)}.html",
            "originalUrl": s,
        }

    # streamtape.com -> https://streamtape.com/e/<id>/
    if bare in ("streamtape.com", "streamtape.to", "streamtape.xyz", "tapewithadblock.org"):
        m = re.match(r"^/(?:v|e)/([a-z0-9_-]{6,})(?:/|$)", path, re.I)
        if not m:
            return None
        return {
            "host": "streamtape",
            "hostLabel": "StreamTape",
            "embedUrl": f"https://streamtape.com/e/{m.group(1)}/",
            "originalUrl": s,
        }

    # seen.st -> https://seen.st/e/<id>
    if bare == "seen.st":
        m = re.match(r"^/(?:v|e)/([a-z0-9_-]{6,})/?$", path, re.I)
        if not m:
            return None
        return {
            "host": "seen",
            "hostLabel": "Seen",
            "embedUrl": f"https://seen.st/e/{m.group(1)}",
            "originalUrl": s,
        }

    # Additional XFileSharing / embeddable video mirrors seen occasionally in forum topics
    if re.search(r"(?:dood|d000d|ds2play|do7go|filemoon|streamwish|wishembed|mixdrop|voe\.sx|vidoza)", bare):
        m = re.match(r"^/(?:e|d|v|f|embed-)?/?([a-z0-9_-]{6,})(?:\.html)?/?", path, re.I)
        if m:
            vid = m.group(1)
            if "mixdrop" in bare:
                embed = f"https://{host}/e/{vid}"
            elif "vidoza" in bare:
                embed = f"https://{host}/embed-{vid}.html"
            elif "voe.sx" in bare:
                embed = f"https://voe.sx/e/{vid}"
            else:
                embed = f"https://{host}/e/{vid}"
            return {
                "host": bare.split(".")[0],
                "hostLabel": bare.split(".")[0].capitalize(),
                "embedUrl": embed,
                "originalUrl": s,
            }

    return None


def _abs_url(u: str, base: str = "https://dropmms.com") -> str:
    s = str(u or "").strip()
    if not s or "spacer.png" in s:
        return ""
    if s.startswith("//"):
        return "https:" + s
    if s.startswith("/"):
        return urljoin(base, s)
    return s


def _canonical_topic_url(href: str) -> str:
    s = _abs_url(href)
    if not s:
        return ""
    sp = urlsplit(s)
    if not sp.path or "/topic/" not in sp.path:
        return ""
    path = sp.path if sp.path.endswith("/") else sp.path + "/"
    return f"https://dropmms.com{path}"


def _fetch_html(path_or_url: str) -> tuple[str, str]:
    """Fetch HTML using curl_cffi chrome impersonation, falling back from .com to .net."""
    sp = urlsplit(path_or_url)
    rel = sp.path + (f"?{sp.query}" if sp.query else "") if sp.scheme else path_or_url
    if not rel.startswith("/"):
        rel = "/" + rel

    last_err: Exception | None = None
    for base in BASE_HOSTS:
        target = base + rel
        try:
            r = requests.get(target, impersonate="chrome", timeout=18)
            if r.status_code == 200 and len(r.text) > 500:
                return r.text, str(r.url or target)
            last_err = RuntimeError(f"HTTP {r.status_code} from {target}")
        except Exception as exc:
            last_err = exc
    raise RuntimeError(str(last_err or "DropMMS unreachable"))


def _parse_int(text: str) -> int:
    digits = re.sub(r"[^0-9]", "", str(text or ""))
    return int(digits) if digits else 0


def _extract_pagination(soup: BeautifulSoup, current_page: int) -> tuple[int, bool]:
    max_page = current_page
    for a in soup.select(".ipsPagination a[data-page], .ipsPagination a[href]"):
        dp = a.get("data-page")
        if dp and str(dp).isdigit():
            max_page = max(max_page, int(dp))
            continue
        href = str(a.get("href") or "")
        m = re.search(r"/page/(\d+)/?", href) or re.search(r"[?&]page=(\d+)", href)
        if m:
            max_page = max(max_page, int(m.group(1)))
    next_link = soup.select_one('.ipsPagination_next:not(.ipsPagination_inactive) a')
    has_more = bool(next_link) or current_page < max_page
    return max_page, has_more


def parse_forum(html: str, forum_slug: str, page: int) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    items: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    for card in soup.select(".tthumb_grid_item"):
        title_link = None
        for a in card.select(".tthumb_gal_title a[href*='/topic/']"):
            if "ipsTag" in (a.get("class") or []):
                continue
            title_link = a
            break
        if not title_link:
            title_link = card.select_one("a[href*='/topic/']")
        if not title_link:
            continue

        topic_url = _canonical_topic_url(title_link.get("href", ""))
        if not topic_url or topic_url in seen_urls:
            continue
        seen_urls.add(topic_url)

        title = (
            title_link.get("title")
            or title_link.get_text(" ", strip=True)
            or "Untitled"
        ).strip()

        thumb_div = card.select_one(".tthumbGridview_img")
        poster = ""
        if thumb_div:
            poster = _abs_url(thumb_div.get("data-background-src") or "")
            if not poster:
                style = str(thumb_div.get("style") or "")
                m = re.search(r"url\(['\"]?([^'\")]+)", style)
                if m:
                    poster = _abs_url(m.group(1))
        if not poster:
            for im in card.select("img"):
                if "ipsUserPhoto" in " ".join(im.parent.get("class") or []):
                    continue
                cand = _abs_url(im.get("data-src") or im.get("src") or "")
                if cand:
                    poster = cand
                    break

        tag_el = card.select_one(".ipsTag_prefix")
        tag = tag_el.get_text(" ", strip=True) if tag_el else ""

        stats = [_parse_int(s.get_text()) for s in card.select(".ipsDataItem_stats_number")]
        replies = stats[0] if len(stats) >= 1 else 0
        views = stats[1] if len(stats) >= 2 else 0

        author_el = card.select_one(".tthumb_gal_item_line .ipsType_break, .tthumb_gal_item_line a[title^='Go to']")
        author_name = author_el.get_text(" ", strip=True) if author_el else ""
        avatar_el = card.select_one(".ipsUserPhoto img")
        author_avatar = _abs_url(avatar_el.get("src") or "") if avatar_el else ""
        time_el = card.select_one("time")
        posted_label = time_el.get_text(" ", strip=True) if time_el else ""
        posted_at = str(time_el.get("datetime") or "") if time_el else ""

        row_id_el = card.select_one("[data-rowid]")
        item_id = (
            str(row_id_el.get("data-rowid"))
            if row_id_el and row_id_el.get("data-rowid")
            else (re.search(r"/topic/(\d+)-", topic_url).group(1) if re.search(r"/topic/(\d+)-", topic_url) else topic_url)
        )

        items.append({
            "id": f"dm-{item_id}",
            "topicId": item_id,
            "title": title,
            "url": topic_url,
            "poster": poster,
            "tag": tag,
            "views": views,
            "replies": replies,
            "author": {
                "name": author_name,
                "avatar": author_avatar,
            },
            "postedAt": posted_at,
            "postedLabel": posted_label,
            "forum": forum_slug,
        })

    total_pages, has_more = _extract_pagination(soup, page)
    return {
        "ok": True,
        "forum": forum_slug,
        "page": page,
        "totalPages": total_pages,
        "hasMore": has_more,
        "items": items,
    }


def parse_search(html: str, page: int, query: str) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    items: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    for li in soup.select("li.ipsStreamItem"):
        a = li.select_one(".ipsStreamItem_title a[href*='/topic/'], a[href*='/topic/']")
        if not a:
            continue
        topic_url = _canonical_topic_url(a.get("href", ""))
        if not topic_url or topic_url in seen_urls:
            continue
        seen_urls.add(topic_url)

        title = a.get_text(" ", strip=True) or "Untitled"
        poster = ""
        for im in li.select(".ipsStreamItem_snippet img, .ipsImage"):
            cand = _abs_url(im.get("data-src") or im.get("src") or "")
            if cand and "reactions/" not in cand:
                poster = cand
                break

        tag_el = li.select_one(".ipsTag_prefix, .ipsBadge")
        tag = tag_el.get_text(" ", strip=True) if tag_el else ""
        author_el = li.select_one(".ipsStreamItem_status a[href*='/profile/']")
        author_name = author_el.get_text(" ", strip=True) if author_el else ""
        time_el = li.select_one("time")
        posted_label = time_el.get_text(" ", strip=True) if time_el else ""
        m_id = re.search(r"/topic/(\d+)-", topic_url)
        item_id = m_id.group(1) if m_id else topic_url

        items.append({
            "id": f"dm-{item_id}",
            "topicId": item_id,
            "title": title,
            "url": topic_url,
            "poster": poster,
            "tag": tag,
            "views": 0,
            "replies": 0,
            "author": {"name": author_name, "avatar": ""},
            "postedAt": str(time_el.get("datetime") or "") if time_el else "",
            "postedLabel": posted_label,
        })

    total_pages, has_more = _extract_pagination(soup, page)
    return {
        "ok": True,
        "query": query,
        "page": page,
        "totalPages": total_pages,
        "hasMore": has_more,
        "items": items,
    }


def _collect_topic_embeds(soup: BeautifulSoup) -> tuple[list[dict[str, Any]], list[str], list[str], list[str]]:
    post = soup.select_one("article .cPost_contentWrap, [data-role='commentContent'], .ipsComment_content")
    if not post:
        post = soup

    embeds: list[dict[str, Any]] = []
    seen_embeds: set[str] = set()
    downloads: list[str] = []
    linked_topics: list[str] = []
    gallery: list[str] = []

    def add_embed(entry: dict[str, str] | None):
        if not entry:
            return
        eu = entry["embedUrl"]
        if eu in seen_embeds:
            return
        seen_embeds.add(eu)
        embeds.append({
            "index": len(embeds),
            "host": entry["host"],
            "hostLabel": entry["hostLabel"],
            "embedUrl": eu,
            "originalUrl": entry["originalUrl"],
        })

    # 1. Inline iframes already placed inside the topic post
    for fr in post.select("iframe"):
        src = _abs_url(fr.get("data-src") or fr.get("src") or "")
        if not src:
            continue
        norm = normalize_embed(src)
        if norm:
            add_embed(norm)
        elif re.match(r"^https?://", src, re.I):
            sp = urlsplit(src)
            h = (sp.hostname or "embed").lower().replace("www.", "")
            if h not in IGNORED_HOSTS:
                add_embed({
                    "host": h.split(".")[0],
                    "hostLabel": h.split(".")[0].capitalize(),
                    "embedUrl": src,
                    "originalUrl": src,
                })

    # 2. Play links inside the post body (excluding share buttons / controls)
    for a in post.select("a[href]"):
        href = str(a.get("href") or "").strip()
        if not href or href.startswith("#") or "?do=findComment" in href:
            continue
        if any(sh in href.lower() for sh in ("twitter.com/share", "facebook.com/sharer", "reddit.com/submit", "linkedin.com/share", "pinterest.com/pin")):
            continue

        norm = normalize_embed(href)
        if norm:
            add_embed(norm)
            continue

        if "/topic/" in href and ("dropmms.com" in href or "dropmms.net" in href):
            tu = _canonical_topic_url(href)
            if tu and tu not in linked_topics:
                linked_topics.append(tu)
            continue

        try:
            sp = urlsplit(href)
            host = (sp.hostname or "").lower().replace("www.", "")
            if host in ("upfiles.com", "cloudfam.io", "d.torupload.com", "torupload.com", "myupload.us", "frdl.io", "mega.nz", "gofile.io"):
                if href not in downloads:
                    downloads.append(href)
        except Exception:
            pass

    # 3. Preview thumbnails inside the post
    for im in post.select("img"):
        src = _abs_url(im.get("data-src") or im.get("src") or "")
        if not src or "reactions/" in src or "emoticons/" in src:
            continue
        if src not in gallery:
            gallery.append(src)

    return embeds, downloads, linked_topics, gallery


def parse_topic(html: str, url: str) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    h1 = soup.select_one("h1.ipsType_pageTitle .ipsType_break, h1.ipsType_pageTitle, h1")
    title = h1.get_text(" ", strip=True) if h1 else "DropMMS Video"
    author_el = soup.select_one("article .cAuthorPane_author a")
    author = author_el.get_text(" ", strip=True) if author_el else ""
    time_el = soup.select_one("article time")
    posted_label = time_el.get_text(" ", strip=True) if time_el else ""

    embeds, downloads, linked_topics, gallery = _collect_topic_embeds(soup)
    hosts_summary: dict[str, int] = {}
    for item in embeds:
        k = item["hostLabel"]
        hosts_summary[k] = hosts_summary.get(k, 0) + 1

    return {
        "ok": True,
        "url": _canonical_topic_url(url) or url,
        "title": title,
        "author": author,
        "postedLabel": posted_label,
        "embeds": embeds,
        "hosts": [{"label": k, "count": v} for k, v in hosts_summary.items()],
        "downloads": downloads,
        "linkedTopics": linked_topics,
        "gallery": gallery[:16],
    }


def cmd_list(args: argparse.Namespace) -> dict[str, Any]:
    forum = args.forum if args.forum in FORUM_BY_SLUG else DEFAULT_FORUM
    page = max(1, min(500, args.page))
    sort_by, sort_dir = SORTS.get(args.sort, SORTS["last_post"])

    path = f"/forum/{forum}/"
    if page > 1:
        path = f"/forum/{forum}/page/{page}/"
    if args.sort and args.sort != "last_post":
        path += f"?{urlencode({'sortby': sort_by, 'sortdirection': sort_dir})}"

    html, _ = _fetch_html(path)
    out = parse_forum(html, forum, page)
    out["forums"] = FORUMS
    return out


def cmd_search(args: argparse.Namespace) -> dict[str, Any]:
    q = str(args.query or "").strip()
    if not q:
        return cmd_list(argparse.Namespace(forum=args.forum, sort="last_post", page=args.page))

    forum = args.forum if args.forum in FORUM_BY_SLUG else DEFAULT_FORUM
    node = FORUM_BY_SLUG[forum]["node"]
    page = max(1, min(100, args.page))
    params = {"q": q, "type": "forums_topic", "nodes": node}
    if page > 1:
        params["page"] = str(page)
    html, _ = _fetch_html(f"/search/?{urlencode(params)}")
    return parse_search(html, page, q)


def cmd_topic(args: argparse.Namespace) -> dict[str, Any]:
    url = str(args.url or "").strip()
    canon = _canonical_topic_url(url)
    if not canon:
        raise ValueError("Valid DropMMS topic URL required")

    html, final_url = _fetch_html(canon)
    data = parse_topic(html, final_url)

    # If a wrapper topic has 0 video links but quotes another topic (e.g. "More Videos"), follow once
    if not data["embeds"] and data["linkedTopics"]:
        ref = data["linkedTopics"][0]
        if ref != canon:
            try:
                ref_html, ref_final = _fetch_html(ref)
                ref_data = parse_topic(ref_html, ref_final)
                if ref_data["embeds"]:
                    data["embeds"] = ref_data["embeds"]
                    data["hosts"] = ref_data["hosts"]
                    if not data["gallery"]:
                        data["gallery"] = ref_data["gallery"]
            except Exception:
                pass
    return data


def main() -> int:
    parser = argparse.ArgumentParser(description="DropMMS scraper JSON CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list")
    p_list.add_argument("--forum", default=DEFAULT_FORUM)
    p_list.add_argument("--sort", default="last_post")
    p_list.add_argument("--page", type=int, default=1)

    p_search = sub.add_parser("search")
    p_search.add_argument("--query", required=True)
    p_search.add_argument("--forum", default=DEFAULT_FORUM)
    p_search.add_argument("--page", type=int, default=1)

    p_topic = sub.add_parser("topic")
    p_topic.add_argument("--url", required=True)

    args = parser.parse_args()
    try:
        if args.cmd == "list":
            result = cmd_list(args)
        elif args.cmd == "search":
            result = cmd_search(args)
        else:
            result = cmd_topic(args)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
