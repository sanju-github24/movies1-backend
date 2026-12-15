import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scrapers"))
import dropmms


SAMPLE_TOPIC_HTML = """
<html><body>
  <h1 class="ipsType_pageTitle">Newly Wed Tamil Wife</h1>
  <article>
    <div class="cPost_contentWrap">
      <a href="https://upfiles.com/8fZb5">https://upfiles.com/8fZb5</a>
      <a href="https://cloudfam.io/a2ed2055c707">https://cloudfam.io/a2ed2055c707</a>
      <a href="https://d.torupload.com/lk9625uectox">https://d.torupload.com/lk9625uectox</a>
      <a href="https://myupload.us/d/rC2MgcauTq">https://myupload.us/d/rC2MgcauTq</a>
      <a href="https://lplaygo.com/yld69g299075">https://lplaygo.com/yld69g299075</a>
      <a href="https://lplaygo.com/a1btkxqb5agx">https://lplaygo.com/a1btkxqb5agx</a>
      <a href="https://vidara.to/v/5DbxPciGiJbFg">https://vidara.to/v/5DbxPciGiJbFg</a>
      <a href="https://streamfiles.net/9i1fdf1a775b.html">https://streamfiles.net/9i1fdf1a775b.html</a>
      <a href="https://streamtape.com/v/Pq8wm6q3Jvf00LG/1795430029735.mp4">https://streamtape.com/v/Pq8wm6q3Jvf00LG/1795430029735.mp4</a>
      <a href="https://seen.st/v/KMdJlT1BOaAA">https://seen.st/v/KMdJlT1BOaAA</a>
      <img src="https://img120.imagehaha.com/th/80445/fwui3dyniqy6.jpg" />
    </div>
  </article>
</body></html>
"""


class DropmmsScraperTests(unittest.TestCase):
    def test_normalize_embed_known_hosts(self):
        self.assertEqual(
            dropmms.normalize_embed("https://lplaygo.com/yld69g299075")["embedUrl"],
            "https://lplaygo.com/e/yld69g299075",
        )
        self.assertEqual(
            dropmms.normalize_embed("https://vidara.to/v/5DbxPciGiJbFg")["embedUrl"],
            "https://vidara.to/e/5DbxPciGiJbFg",
        )
        self.assertEqual(
            dropmms.normalize_embed("https://streamfiles.net/9i1fdf1a775b.html")["embedUrl"],
            "https://streamfiles.net/e/9i1fdf1a775b.html",
        )
        self.assertEqual(
            dropmms.normalize_embed("https://streamtape.com/v/Pq8wm6q3Jvf00LG/1795430029735.mp4")["embedUrl"],
            "https://streamtape.com/e/Pq8wm6q3Jvf00LG/",
        )
        self.assertEqual(
            dropmms.normalize_embed("https://seen.st/v/KMdJlT1BOaAA")["embedUrl"],
            "https://seen.st/e/KMdJlT1BOaAA",
        )

    def test_normalize_embed_ignores_downloads_and_images(self):
        for ignored in [
            "https://upfiles.com/8fZb5",
            "https://cloudfam.io/a2ed2055c707",
            "https://d.torupload.com/lk9625uectox",
            "https://myupload.us/d/rC2MgcauTq",
            "https://imagetwist.com/abc/test.jpg",
            "https://dropmms.com/topic/123-abc/",
        ]:
            self.assertIsNone(dropmms.normalize_embed(ignored))

    def test_parse_topic_collects_ordered_embeds_and_downloads(self):
        parsed = dropmms.parse_topic(
            SAMPLE_TOPIC_HTML,
            "https://dropmms.com/topic/404359-newly-wed/",
        )
        self.assertTrue(parsed["ok"])
        self.assertEqual(
            [e["embedUrl"] for e in parsed["embeds"]],
            [
                "https://lplaygo.com/e/yld69g299075",
                "https://lplaygo.com/e/a1btkxqb5agx",
                "https://vidara.to/e/5DbxPciGiJbFg",
                "https://streamfiles.net/e/9i1fdf1a775b.html",
                "https://streamtape.com/e/Pq8wm6q3Jvf00LG/",
                "https://seen.st/e/KMdJlT1BOaAA",
            ],
        )
        self.assertEqual(len(parsed["downloads"]), 4)
        self.assertEqual(len(parsed["gallery"]), 1)


if __name__ == "__main__":
    unittest.main()
