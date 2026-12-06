import unittest
from unittest.mock import patch

from bridge import transcribe


class TranscriptionTests(unittest.TestCase):
    def test_segment_boundary_inside_ukrainian_word(self):
        segments = [{"text": " Вони заміж"}, {"text": "ні,"}, {"text": " я знаю."}]
        with patch("bridge.post", return_value={"segments": segments}):
            result = transcribe("http://unused", bytes(16000), "uk")
        self.assertEqual(result["text"], "Вони заміжні, я знаю.")


if __name__ == "__main__":
    unittest.main()

