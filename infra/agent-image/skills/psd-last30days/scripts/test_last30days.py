"""Tests for last30days.py — psd-last30days engine.

Covers: CLI arg parsing + normalization (including --format selection and its
--user requirement, day/limit clamping, source selection), one source adapter
(Hacker News) with fully mocked HTTP I/O, the host/scheme allowlist on _fetch,
and the stored-XSS escaping guarantee of the HTML renderer.

No network is touched: _fetch is monkeypatched. Run:
    uv run --python 3.12 --no-project python3 -m unittest \
        infra/agent-image/skills/psd-last30days/scripts/test_last30days.py
or simply:
    python3 -m unittest test_last30days   (from this directory)
"""

import contextlib
import datetime as dt
import io
import json
import os
import sys
import time
import types
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import last30days  # noqa: E402


def _run_main(argv):
    """Run main(argv) with gather() stubbed (no network) and capture stdout JSON."""
    empty = {name: [] for name in last30days.ALL_SOURCES}
    buf = io.StringIO()
    with mock.patch.object(last30days, "gather", return_value=(empty, [])):
        with contextlib.redirect_stdout(buf):
            last30days.main(argv)
    return json.loads(buf.getvalue())


def _cfg(argv):
    return last30days.normalize_config(last30days.build_parser().parse_args(argv))


class ConfigTests(unittest.TestCase):
    def test_topic_required(self):
        with self.assertRaises(last30days.ConfigError) as ctx:
            _cfg([])
        self.assertEqual(ctx.exception.code, "bad_args")

    def test_topic_accepts_query_alias(self):
        cfg = _cfg(["--query", "gpt-5"])
        self.assertEqual(cfg["topic"], "gpt-5")

    def test_default_format_is_md_and_needs_no_user(self):
        cfg = _cfg(["--topic", "chromebooks"])
        self.assertEqual(cfg["fmt"], "md")
        self.assertEqual(cfg["days"], 30)
        self.assertEqual(cfg["sources"], list(last30days.ALL_SOURCES))

    def test_invalid_format_rejected_by_argparse(self):
        # argparse-level failures exit via _fail, honoring the JSON contract.
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            with self.assertRaises(SystemExit):
                last30days.build_parser().parse_args(["--topic", "x", "--format", "pdf"])
        out = json.loads(buf.getvalue())
        self.assertEqual(out["status"], "error")
        self.assertEqual(out["error"], "bad_args")

    def test_non_integer_days_honors_json_error_contract(self):
        # `--days "last week"` fails inside argparse's type=int, which must
        # still emit the JSON error envelope, not a plain-text usage dump.
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            with self.assertRaises(SystemExit):
                last30days.build_parser().parse_args(["--topic", "x", "--days", "last week"])
        out = json.loads(buf.getvalue())
        self.assertEqual(out["error"], "bad_args")
        self.assertIn("days", out["message"])

    def test_overlong_user_email_rejected(self):
        long_email = "a" * 250 + "@x.example"  # > 254 chars
        self.assertFalse(last30days.valid_email(long_email))
        with self.assertRaises(last30days.ConfigError):
            _cfg(["--topic", "x", "--format", "html", "--user", long_email])

    def test_html_requires_user(self):
        with self.assertRaises(last30days.ConfigError) as ctx:
            _cfg(["--topic", "x", "--format", "html"])
        self.assertEqual(ctx.exception.code, "bad_args")

    def test_both_requires_valid_user_email(self):
        with self.assertRaises(last30days.ConfigError):
            _cfg(["--topic", "x", "--format", "both", "--user", "not-an-email"])
        cfg = _cfg(["--topic", "x", "--format", "both", "--user", "a@psd401.net"])
        self.assertEqual(cfg["fmt"], "both")
        self.assertEqual(cfg["user"], "a@psd401.net")

    def test_days_and_limit_are_clamped(self):
        cfg = _cfg(["--topic", "x", "--days", "999", "--limit", "999"])
        self.assertEqual(cfg["days"], last30days.MAX_DAYS)
        self.assertEqual(cfg["limit"], last30days.MAX_LIMIT)
        cfg2 = _cfg(["--topic", "x", "--days", "0", "--limit", "-5"])
        self.assertEqual(cfg2["days"], 1)
        self.assertEqual(cfg2["limit"], 1)

    def test_source_subset_selection_dedupes_and_orders(self):
        cfg = _cfg(["--topic", "x", "--sources", "web,hackernews,web"])
        # Canonical order preserved (hackernews before web), duplicates removed.
        self.assertEqual(cfg["sources"], ["hackernews", "web"])

    def test_unknown_source_rejected(self):
        with self.assertRaises(last30days.ConfigError) as ctx:
            _cfg(["--topic", "x", "--sources", "twitter"])
        self.assertIn("unknown source", ctx.exception.message)

    def test_topic_length_capped(self):
        with self.assertRaises(last30days.ConfigError):
            _cfg(["--topic", "z" * (last30days.MAX_TOPIC_CHARS + 1)])


class FetchGuardTests(unittest.TestCase):
    def test_rejects_non_https(self):
        with self.assertRaises(ValueError):
            last30days._fetch("http://hn.algolia.com/api/v1/search")

    def test_rejects_non_allowlisted_host(self):
        with self.assertRaises(ValueError):
            last30days._fetch("https://evil.example.com/api")

    def test_allowlist_covers_every_adapter_host(self):
        for host in ("hn.algolia.com", "www.reddit.com", "export.arxiv.org",
                     "api.github.com", "news.google.com"):
            self.assertIn(host, last30days.ALLOWED_HOSTS)

    def test_check_url_reused_by_guard(self):
        # _check_url is the single gate used by both _fetch and the redirect handler.
        last30days._check_url("https://api.github.com/search/repositories")  # no raise
        with self.assertRaises(ValueError):
            last30days._check_url("https://internal.evil/x")

    def test_redirect_off_allowlist_is_refused(self):
        handler = last30days._GuardedRedirectHandler()
        with self.assertRaises(ValueError):
            handler.redirect_request(
                mock.Mock(), mock.Mock(), 302, "Found", {},
                "https://169.254.169.254/latest/meta-data/")

    def test_cross_host_redirect_strips_authorization(self):
        handler = last30days._GuardedRedirectHandler()
        req = last30days.urllib.request.Request(
            "https://api.github.com/search/repositories?q=x",
            headers={"Authorization": "Bearer secret", "User-Agent": "t"})
        new_req = handler.redirect_request(
            req, None, 302, "Found", {}, "https://news.google.com/rss/search?q=x")
        self.assertIsNotNone(new_req)
        self.assertFalse(new_req.has_header("Authorization"))

    def test_same_host_redirect_keeps_authorization(self):
        handler = last30days._GuardedRedirectHandler()
        req = last30days.urllib.request.Request(
            "https://api.github.com/search/repositories?q=x",
            headers={"Authorization": "Bearer secret"})
        new_req = handler.redirect_request(
            req, None, 302, "Found", {}, "https://api.github.com/search/repositories?q=x&page=2")
        self.assertIsNotNone(new_req)
        self.assertTrue(new_req.has_header("Authorization"))

    def test_oversized_response_is_rejected(self):
        big = b"x" * (last30days.MAX_RESPONSE_BYTES + 10)

        class _Resp:
            def read(self, n=-1):
                return big[:n] if n and n > 0 else big
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        class _Opener:
            def open(self, *a, **k):
                return _Resp()

        with mock.patch.object(last30days.urllib.request, "build_opener", return_value=_Opener()):
            with self.assertRaises(ValueError):
                last30days._fetch("https://hn.algolia.com/api/v1/search")


_HN_PAYLOAD = json.dumps({
    "hits": [
        {"objectID": "1", "title": "Alpha ships thing", "url": "https://a.example/x",
         "points": 5, "num_comments": 2, "created_at": "2026-07-09T10:00:00.000Z"},
        {"objectID": "2", "title": "Beta bigger news", "url": "https://b.example/y",
         "points": 120, "num_comments": 44, "created_at": "2026-07-08T10:00:00.000Z"},
        {"objectID": "3", "story_title": "Gamma via story_title", "url": None,
         "points": 30, "num_comments": 1, "created_at": "2026-07-07T10:00:00.000Z"},
        {"objectID": "4", "title": "", "points": 9},  # skipped: no title
    ]
}).encode("utf-8")


class HackerNewsAdapterTests(unittest.TestCase):
    def setUp(self):
        self.cutoff = dt.datetime(2026, 6, 15, tzinfo=dt.timezone.utc)

    def test_parses_ranks_and_backfills_urls(self):
        with mock.patch.object(last30days, "_fetch", return_value=_HN_PAYLOAD) as fetched:
            items = last30days.source_hackernews("thing", self.cutoff, limit=10)
        # The single HTTP call must target the allowlisted HN endpoint.
        self.assertTrue(fetched.call_args[0][0].startswith("https://hn.algolia.com/"))
        # Empty-title hit dropped; three remain.
        self.assertEqual(len(items), 3)
        # Sorted by points desc: Beta (120) first.
        self.assertEqual(items[0]["title"], "Beta bigger news")
        self.assertEqual(items[0]["score"], 120)
        self.assertIn("120 pts, 44 comments", items[0]["score_label"])
        # story_title fallback used, and a null url backfills to the HN item page.
        gamma = next(i for i in items if i["title"] == "Gamma via story_title")
        self.assertEqual(gamma["url"], "https://news.ycombinator.com/item?id=3")

    def test_limit_is_respected(self):
        with mock.patch.object(last30days, "_fetch", return_value=_HN_PAYLOAD):
            items = last30days.source_hackernews("thing", self.cutoff, limit=1)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "Beta bigger news")

    def test_run_source_converts_adapter_failure_to_warning(self):
        with mock.patch.object(last30days, "_fetch", side_effect=ValueError("boom")):
            name, items, warning = last30days.run_source(
                "hackernews", "thing", self.cutoff, 10, 30)
        self.assertEqual(name, "hackernews")
        self.assertEqual(items, [])
        self.assertIn("Hacker News", warning)


def _item(source, title, url="https://ok.example/p", score=None, label="", published=None, snippet=""):
    return {"source": source, "title": title, "url": url, "score": score,
            "score_label": label, "published": published, "snippet": snippet}


class RenderTests(unittest.TestCase):
    def _results(self):
        return {
            "hackernews": [_item("hackernews", "HN top", score=100, label="100 pts, 5 comments",
                                 published=dt.datetime(2026, 7, 9, tzinfo=dt.timezone.utc))],
            "web": [_item("web", "Press headline", label="Some Paper")],
            "reddit": [], "arxiv": [], "github": [],
        }

    def test_markdown_is_cited_and_structured(self):
        md = last30days.render_markdown("gpt-5", 30, "2026-06-10", "2026-07-10 12:00Z",
                                        self._results(), warnings=[],
                                        sources=list(last30days.ALL_SOURCES))
        self.assertIn("# Last-30-days brief: gpt-5", md)
        self.assertIn("## Hacker News", md)
        self.assertIn("https://ok.example/p", md)          # citation present
        self.assertIn("What's surfacing", md)
        self.assertIn("Returned nothing in this window", md)  # reddit/arxiv/github empty

    def test_renderers_never_mention_unqueried_sources(self):
        # --sources hackernews: results carries ONLY that key. The brief must not
        # claim Reddit/arXiv/GitHub/Web "returned nothing" — they were never queried.
        results = {"hackernews": [_item("hackernews", "HN top", score=3, label="3 pts")]}
        md = last30days.render_markdown("x", 30, "2026-06-10", "2026-07-10 12:00Z",
                                        results, warnings=[], sources=["hackernews"])
        self.assertNotIn("Returned nothing in this window", md)
        self.assertNotIn("Reddit (0)", md)  # header counts only the queried source
        self.assertIn("Hacker News (1)", md)
        page = last30days.render_html("x", 30, "2026-06-10", "2026-07-10 12:00Z",
                                      results, warnings=[], sources=["hackernews"])
        self.assertNotIn("Returned nothing in this window", page)
        self.assertNotIn("Reddit (0)", page)

    def test_html_escapes_hostile_source_content(self):
        evil = {
            "hackernews": [_item("hackernews", "<script>alert(1)</script>",
                                 url="javascript:alert(2)", score=1, label="<b>x</b>")],
            "reddit": [], "arxiv": [], "github": [], "web": [],
        }
        page = last30days.render_html("<img src=x onerror=alert(3)>", 30,
                                      "2026-06-10", "2026-07-10 12:00Z", evil, warnings=[],
                                      sources=list(last30days.ALL_SOURCES))
        # Topic and title are escaped, not live markup.
        self.assertNotIn("<script>alert(1)</script>", page)
        self.assertIn("&lt;script&gt;", page)
        self.assertNotIn("<img src=x onerror=alert(3)>", page)
        # A javascript: URL is never emitted as an href.
        self.assertNotIn("javascript:alert(2)", page)
        # Self-contained: no external resource references.
        self.assertNotIn("http://", page.replace("http://www.w3.org", ""))

    def test_failed_source_not_listed_as_returned_nothing(self):
        # A source that FAILED (warning present) must not also be reported as
        # "returned nothing" — that would misread an outage as absence of chatter.
        results = {"hackernews": [_item("hackernews", "HN top", score=3, label="3 pts")],
                   "reddit": []}
        warnings = ["Reddit: HTTPError: HTTP Error 429: Too Many Requests"]
        md = last30days.render_markdown("x", 30, "2026-06-10", "2026-07-10 12:00Z",
                                        results, warnings=warnings,
                                        sources=["hackernews", "reddit"])
        self.assertIn("Source unavailable — Reddit", md)
        self.assertNotIn("Returned nothing in this window", md)
        page = last30days.render_html("x", 30, "2026-06-10", "2026-07-10 12:00Z",
                                      results, warnings=warnings,
                                      sources=["hackernews", "reddit"])
        self.assertNotIn("Returned nothing in this window", page)

    def test_genuinely_empty_source_still_listed(self):
        results = {"hackernews": [_item("hackernews", "HN top", score=3, label="3 pts")],
                   "reddit": []}
        md = last30days.render_markdown("x", 30, "2026-06-10", "2026-07-10 12:00Z",
                                        results, warnings=[],
                                        sources=["hackernews", "reddit"])
        self.assertIn("Returned nothing in this window: Reddit.", md)

    def test_safe_url_filters_non_http_schemes(self):
        self.assertEqual(last30days._safe_url("https://a.example/x"), "https://a.example/x")
        self.assertEqual(last30days._safe_url("javascript:alert(1)"), "")
        self.assertEqual(last30days._safe_url("data:text/html,x"), "")
        self.assertEqual(last30days._safe_url(""), "")

    def test_recurring_terms_excludes_topic_and_stopwords(self):
        results = {
            "hackernews": [_item("hackernews", "Model release benchmark benchmark"),
                           _item("hackernews", "Benchmark of the model")],
            "reddit": [], "arxiv": [], "github": [], "web": [],
        }
        terms = dict(last30days.recurring_terms(results, "model"))
        self.assertIn("benchmark", terms)   # appears 3x across titles
        self.assertNotIn("model", terms)    # topic word excluded
        self.assertNotIn("the", terms)      # stopword excluded


class MainOutputTests(unittest.TestCase):
    def test_md_mode_emits_brief_and_no_url(self):
        out = _run_main(["--topic", "kubernetes"])
        self.assertEqual(out["status"], "ok")
        self.assertIn("brief_markdown", out)
        self.assertNotIn("url", out)
        self.assertEqual(out["total_items"], 0)

    def test_both_degrades_to_md_when_the_page_cannot_be_written(self):
        err = last30days.HtmlWriteError("upstream_error", "disk full")
        with mock.patch.object(last30days, "write_html", side_effect=err):
            out = _run_main(["--topic", "x", "--format", "both", "--user", "a@psd401.net"])
        # The already-computed Markdown is still delivered; the failure is a warning.
        self.assertEqual(out["status"], "ok")
        self.assertIn("brief_markdown", out)
        self.assertNotIn("html_path", out)
        self.assertTrue(any("HTML page could not be written" in w for w in out["warnings"]))

    def test_html_only_fails_hard_when_the_page_cannot_be_written(self):
        err = last30days.HtmlWriteError("upstream_error", "disk full")
        empty = {name: [] for name in last30days.ALL_SOURCES}
        with mock.patch.object(last30days, "gather", return_value=(empty, [])):
            with mock.patch.object(last30days, "write_html", side_effect=err):
                with contextlib.redirect_stdout(io.StringIO()):
                    with self.assertRaises(SystemExit):
                        last30days.main(["--topic", "x", "--format", "html", "--user", "a@psd401.net"])

    def test_html_mode_writes_a_local_page_and_uploads_nothing(self):
        # #2034: the page is delivered privately through Atrium, never as a
        # public-by-link file.
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "brief.html")
            publisher = types.ModuleType("artifact_publisher")
            publisher.publish_artifact = mock.Mock()
            with mock.patch.dict(sys.modules, {"artifact_publisher": publisher}):
                out = _run_main(["--topic", "x y", "--format", "html",
                                 "--user", "a@psd401.net", "--out", target])
            with open(target, encoding="utf-8") as fh:
                self.assertIn("<html", fh.read().lower())
        publisher.publish_artifact.assert_not_called()
        self.assertEqual(out["html_path"], target)
        self.assertEqual(out["sharing"], "local-file")
        self.assertNotIn("url", out)
        self.assertIn("psd-atrium/run.js create-artifact", out["deliver_with"])
        self.assertIn("--code-file", out["deliver_with"])
        self.assertNotIn("public", out["deliver_with"])
        self.assertNotIn("brief_markdown", out)

    def test_deliver_with_never_expands_shell_syntax_in_the_topic(self):
        import shlex
        import subprocess
        topic = "gpt-5 $(touch /tmp/pwned-2034) `id` $HOME 'quoted'"
        path = "/tmp/a dir/$(x).html"
        cmd = last30days.atrium_delivery_command(path, topic)
        # Parsed the way a POSIX shell will parse it: every argument literal.
        self.assertEqual(shlex.split(cmd), [
            "node", "/opt/psd-skills/psd-atrium/run.js", "create-artifact",
            "--title", f"Last 30 days: {topic}", "--code-file", path,
            "--body-format", "html",
        ])
        # And a real shell agrees: echo the args instead of running node.
        out = subprocess.run(
            ["bash", "-c", cmd.replace("node ", "printf '%s\\n' ", 1)],
            capture_output=True, text=True, check=True,
        ).stdout.splitlines()
        self.assertIn(f"Last 30 days: {topic}", out)
        self.assertIn(path, out)

    def test_out_is_only_for_html(self):
        with self.assertRaises(last30days.ConfigError):
            _cfg(["--topic", "x", "--out", "/tmp/a.html"])


_REDDIT_ATOM = b"""<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <!-- a feed comment: its non-string tag must not crash the parser -->
  <entry>
    <title>Cool post about thing</title>
    <link rel="self" href="https://www.reddit.com/api/self-link"/>
    <link rel="alternate" href="https://www.reddit.com/r/foo/comments/1/cool_post/"/>
    <updated>2026-07-09T10:00:00+00:00</updated>
    <category term="foo" label="r/foo"/>
  </entry>
  <entry>
    <title>Ancient post</title>
    <link href="https://www.reddit.com/r/foo/comments/2/old/"/>
    <updated>2020-01-01T00:00:00+00:00</updated>
  </entry>
</feed>
"""


def _tree(*comments):
    return {"data": [
        {"kind": "t1", "data": {"author": author, "body": body, "score": score, "replies": ""}}
        for author, body, score in comments
    ]}


class RedditAdapterTests(unittest.TestCase):
    def setUp(self):
        self.cutoff = dt.datetime(2026, 6, 15, tzinfo=dt.timezone.utc)
        self.fetched = []

    def _run(self, *, feed=_REDDIT_ATOM, search=(), scores=None, tree=None, query="thing", days=30):
        """source_reddit with each outside service answering, or failing when
        its answer is an exception."""
        def answer(value):
            if isinstance(value, Exception):
                raise value
            return value if isinstance(value, bytes) else json.dumps(value).encode()

        def fetch(url, headers=None):
            self.fetched.append(url)
            if "search.rss" in url:
                return answer(feed)
            if "/posts/ids" in url:
                return answer(scores or {"data": []})
            return answer(tree or {"data": []})

        def relay(*_args):
            if isinstance(search, Exception):
                raise search
            return list(search)

        with mock.patch.object(last30days, "_fetch", side_effect=fetch), \
                mock.patch.object(last30days, "_amazon_search", side_effect=relay):
            return last30days.source_reddit(query, self.cutoff, limit=10, days=days)

    def test_picks_alternate_link_and_filters_old_entries(self):
        items = self._run()
        # Ancient entry dropped by the cutoff filter; rel="self" link skipped.
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["url"], "https://www.reddit.com/r/foo/comments/1/cool_post/")
        self.assertEqual(items[0]["score_label"], "r/foo")

    def test_window_param_tracks_days(self):
        for days, expected in ((7, "t=week"), (30, "t=month"), (60, "t=year")):
            self.fetched.clear()
            self._run(days=days)
            self.assertIn(expected, self.fetched[0])

    def test_search_results_get_scores_and_top_comments(self):
        items = self._run(
            feed=urllib.error.URLError("429"),
            search=[
                {"title": "Chromebook repair costs : r/k12sysadmin", "text": "Screens",
                 "url": "https://www.reddit.com/r/k12sysadmin/comments/abc/chromebook/"},
                {"title": "r/k12sysadmin", "url": "https://www.reddit.com/r/k12sysadmin/"},
            ],
            scores={"data": [{"id": "abc", "score": 40, "num_comments": 12,
                              "subreddit": "k12sysadmin", "created_utc": 1782000000}]},
            tree=_tree(("AutoModerator", "Read the rules", 900), ("someone", "Buy spares", 31),
                       ("[deleted]", "[deleted]", 50), ("other", "Charge a fee", 5)),
            query="chromebook repair",
        )
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["title"], "Chromebook repair costs")
        self.assertEqual(items[0]["score_label"], "r/k12sysadmin, 40 upvotes, 12 comments")
        self.assertEqual(
            items[0]["snippet"],
            "Top comments: “Buy spares” (31 upvotes) / “Charge a fee” (5 upvotes)")
        self.assertNotIn("someone", json.dumps(items, default=str))

    def test_the_archive_never_receives_the_topic(self):
        self._run(scores={"data": [{"id": "1", "score": 5, "num_comments": 2}]})
        archive = [url for url in self.fetched if "arctic-shift" in url]
        self.assertEqual(len(archive), 2)
        self.assertFalse([url for url in archive if "thing" in url])

    def test_unrelated_threads_are_dropped(self):
        self.assertEqual(self._run(query="bus driver shortage"), [])

    def test_archive_outage_keeps_the_thread(self):
        items = self._run(scores=urllib.error.URLError("down"))
        self.assertEqual(len(items), 1)
        self.assertIsNone(items[0]["score"])

    def test_both_routes_failing_is_an_outage(self):
        # The warning has to name both, or the feed's refusal hides why search failed.
        with self.assertRaisesRegex(RuntimeError, "web search: .*refused.*feed: .*429"):
            self._run(feed=urllib.error.URLError("429"), search=urllib.error.URLError("refused"))


class ArxivAdapterTests(unittest.TestCase):
    CUTOFF = dt.datetime(2026, 6, 10, tzinfo=dt.timezone.utc)
    FEED = b"""<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>Gemini in class</title><published>2026-06-20T00:00:00Z</published>
      <link rel="alternate" href="https://arxiv.org/abs/2606.00001"/></entry></feed>"""
    BUSY = urllib.error.HTTPError("https://export.arxiv.org", 503, "busy", {}, None)

    def setUp(self):
        patcher = mock.patch.object(last30days.time, "sleep")
        self.sleep = patcher.start()
        self.addCleanup(patcher.stop)

    def _run(self, replies, search):
        with mock.patch.object(last30days, "_fetch", side_effect=replies) as fetched, \
                mock.patch.object(last30days, "_amazon_search", side_effect=search):
            return last30days.source_arxiv("Gemini in schools", self.CUTOFF, 5), fetched

    def test_asks_for_every_word_of_the_topic(self):
        items, fetched = self._run([self.FEED], AssertionError("not needed"))
        self.assertEqual([i["title"] for i in items], ["Gemini in class"])
        self.assertIn("all%3Agemini%20AND%20all%3Aschools&", fetched.call_args.args[0])

    def test_a_brief_overload_is_tried_again(self):
        items, _ = self._run([self.BUSY, self.FEED], AssertionError("not needed"))
        self.assertEqual(len(items), 1)
        self.sleep.assert_called_once_with(last30days.ARXIV_RETRY_WAIT)

    def test_web_search_stands_in_when_arxiv_is_down(self):
        found = [
            {"title": "[2606.00002] Tutors", "url": "https://arxiv.org/abs/2606.00002",
             "text": "About tutors", "publishedAt": "2026-06-21T00:00:00"},
            {"title": "Listing", "url": "https://arxiv.org/list/cs.AI/recent", "text": ""},
        ]
        items, _ = self._run([self.BUSY, TimeoutError()], [found])
        self.assertEqual([(i["title"], i["source"]) for i in items], [("Tutors", "arxiv")])

    def test_the_warning_names_both_failures(self):
        with self.assertRaisesRegex(RuntimeError, "503.*web search: ValueError: off"):
            self._run([self.BUSY, self.BUSY], ValueError("off"))


class WebAdapterTests(unittest.TestCase):
    CUTOFF = dt.datetime(2026, 6, 15, tzinfo=dt.timezone.utc)
    NEWS = b"""<rss><channel><item><title>Levy passes - The News</title>
      <link>https://news.google.com/rss/articles/1</link><source>The News</source>
      <pubDate>Thu, 09 Jul 2026 10:00:00 GMT</pubDate></item></channel></rss>"""

    def test_merges_both_searches_and_folds_the_same_headline(self):
        found = [
            {"title": "Levy passes", "url": "https://www.news.example/levy", "text": "It passed."},
            {"title": "Levy thread", "url": "https://www.reddit.com/r/a/comments/9/levy/"},
            {"title": "Bad link", "url": "javascript:alert(1)"},
        ]
        with mock.patch.object(last30days, "_fetch", return_value=self.NEWS), \
                mock.patch.object(last30days, "_amazon_search", return_value=found):
            items = last30days.source_web("levy", self.CUTOFF, 10, 30)
        self.assertEqual([item["url"] for item in items], ["https://www.news.example/levy"])
        self.assertEqual(items[0]["score_label"], "news.example")

    def test_google_news_alone_still_answers(self):
        with mock.patch.object(last30days, "_fetch", return_value=self.NEWS), \
                mock.patch.object(last30days, "_amazon_search", side_effect=OSError("refused")):
            items = last30days.source_web("levy", self.CUTOFF, 10, 30)
        self.assertEqual(items[0]["title"], "Levy passes")


class StoryGroupTests(unittest.TestCase):
    def test_groups_one_story_across_places(self):
        results = {
            "reddit": [_item("reddit", "District drops student phone ban after protest", label="r/teachers, 5 upvotes")],
            "web": [
                _item("web", "Protest leads district to drop phone ban", label="The News"),
                _item("web", "New phone cases for summer", label="Shop"),
            ],
        }
        stories = last30days.group_stories(results, "phone ban", ["reddit", "web"])
        self.assertEqual(len(stories), 1)
        self.assertEqual(len(stories[0]), 2)
        for render in (last30days.render_markdown, last30days.render_html):
            page = render("phone ban", 30, "2026-06-15", "now", results, [], ["reddit", "web"])
            self.assertIn("Same story in several places", page)

    def test_sharing_only_the_topic_is_not_one_story(self):
        results = {"web": [
            _item("web", "Student phone ban begins", label="A"),
            _item("web", "Student phone ban survey", label="B"),
        ]}
        self.assertEqual(last30days.group_stories(results, "student phone ban", ["web"]), [])


class CleanTests(unittest.TestCase):
    def test_entity_encoded_tags_are_stripped_not_revealed(self):
        # Unescape-then-strip: '&lt;script&gt;' must not survive as a literal tag
        # in the (unescaped) Markdown brief.
        self.assertEqual(
            last30days._clean("Cool &lt;script&gt;alert(1)&lt;/script&gt; product"),
            "Cool alert(1) product")

    def test_literal_tags_still_stripped(self):
        self.assertEqual(last30days._clean("<b>Bold</b> move"), "Bold move")

    def test_local_normalizes_non_string_tags(self):
        # XML comments/PIs expose a callable tag; _local must not crash on them.
        self.assertEqual(last30days._local(last30days.ET.Comment), "")
        self.assertEqual(last30days._local("{ns}entry"), "entry")


class DedupeTests(unittest.TestCase):
    def test_folds_duplicates_by_normalized_title_and_url(self):
        results = {
            "hackernews": [_item("hackernews", "Big Model Released!", url="https://a.example/story")],
            "web": [
                _item("web", "big model released", url="https://news.example/other"),  # dup title
                _item("web", "Fresh headline", url="https://a.example/story/"),        # dup url
                _item("web", "Unique story", url="https://unique.example/x"),
            ],
        }
        deduped = last30days.dedupe(results, ["hackernews", "web"])
        self.assertEqual(len(deduped["hackernews"]), 1)  # first occurrence kept
        self.assertEqual([i["title"] for i in deduped["web"]], ["Unique story"])


class GatherTests(unittest.TestCase):
    def test_deadline_converts_stalled_source_to_warning(self):
        cutoff = dt.datetime(2026, 6, 15, tzinfo=dt.timezone.utc)

        def slow_run_source(name, query, cutoff, limit, days):
            if name == "reddit":
                time.sleep(5)
            return name, [], None

        with mock.patch.object(last30days, "run_source", side_effect=slow_run_source):
            results, warnings = last30days.gather(
                ["hackernews", "reddit"], "x", cutoff, 5, 30, deadline=0.2)
        # The fast source's result survives; the stalled one becomes a warning.
        self.assertEqual(results["hackernews"], [])
        self.assertEqual(results["reddit"], [])
        self.assertTrue(any("no response within" in w for w in warnings))


class HtmlWriteTests(unittest.TestCase):
    def test_out_must_be_html(self):
        with self.assertRaises(last30days.HtmlWriteError) as ctx:
            last30days.write_html("<html></html>", "/tmp/brief.txt")
        self.assertEqual(ctx.exception.code, "bad_args")

    def test_default_path_is_slugged_and_dated(self):
        import datetime as _dt
        path = last30days.default_html_path(
            "GPT-5 & schools!", _dt.datetime(2026, 11, 11, 6, 5, 0))
        self.assertTrue(path.endswith("last30days-gpt-5-schools-20261111-060500.html"))


if __name__ == "__main__":
    unittest.main()
