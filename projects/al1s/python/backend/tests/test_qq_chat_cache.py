import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from al1s.meme_workshop.runtime import chat_cache


@unittest.skipUnless(os.name == "posix", "QQ cache control runs in the Linux container")
class TestQqChatCache(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def test_clear_only_files_in_dedicated_cache(self):
        cache = self.root / "Cache"
        nested = cache / "Cache_Data"
        nested.mkdir(parents=True)
        (cache / "index").write_bytes(b"index")
        (nested / "entry").write_bytes(b"data")
        (nested / "empty").touch()
        history = self.root / "nt_msg.db"
        history.write_bytes(b"preserve")
        (cache / "link").symlink_to(history)
        (cache / "outside").symlink_to(self.root, target_is_directory=True)

        self.assertEqual(chat_cache(self.root), {"size_bytes": 9, "removed_bytes": 0, "skipped_files": 0})
        self.assertEqual(chat_cache(self.root, clean=True), {"size_bytes": 0, "removed_bytes": 9, "skipped_files": 0})
        self.assertTrue(cache.is_dir())
        self.assertEqual(list(nested.iterdir()), [])
        self.assertEqual(history.read_bytes(), b"preserve")
        self.assertEqual(chat_cache(self.root, clean=True), {"size_bytes": 0, "removed_bytes": 0, "skipped_files": 0})

    def test_rejects_a_redirected_cache_root(self):
        client = self.root / "client"
        client.mkdir()
        other = self.root / "other"
        other.mkdir()
        protected = other / "keep"
        protected.touch()
        (client / "Cache").symlink_to(other, target_is_directory=True)

        with self.assertRaises(OSError):
            chat_cache(client, clean=True)
        self.assertTrue(protected.is_file())

    def test_counts_and_clears_additional_regenerable_caches(self):
        account = "nt_qq_" + "a" * 32
        pending = (
            "Cache/Cache_Data/body",
            "Partitions/qq-browser-tab/Code Cache/js/code",
            "Partitions/qqnt_1234/DawnWebGPUCache/shader",
            "global/nt_data/WeatherBgCache/sunny/background.mp4",
            f"{account}/nt_data/Video/2026-12/Thumb/preview.png",
            f"{account}/nt_data/Pic/2026-12/Thumb/preview.jpg",
            f"{account}/nt_data/File/Thumb/preview.jpg",
        )
        retained = (
            "Partitions/qqnt_1234/IndexedDB/account.db",
            "Partitions/unregistered/Cache/data",
            f"{account}/nt_db/nt_msg.db",
            f"{account}/nt_data/Video/2026-12/Ori/original.mp4",
            f"{account}/nt_data/Pic/2026-12/Ori/original.jpg",
            f"{account}/nt_data/File/downloaded.zip",
            f"{account}/nt_data/Ptt/2026-12/Ori/voice.amr",
            f"{account}/nt_data/Emoji/favorite.png",
            f"{account}/nt_data/log/qq.log",
        )
        for name in (*pending, *retained):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b"x")

        self.assertEqual(chat_cache(self.root)["size_bytes"], len(pending))
        self.assertEqual(chat_cache(self.root, clean=True)["removed_bytes"], len(pending))
        self.assertEqual(chat_cache(self.root)["size_bytes"], 0)
        self.assertTrue(all((self.root / path).read_bytes() == b"x" for path in retained))
