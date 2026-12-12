import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import torch

sys.path.insert(0, str(Path.cwd().parent / "al1s-deployment/comfy-resources"))
from al1s_resources.refine_region import RefineCrop, RefinePaste, _chest_bounds, _targets_chest
from al1s_resources.refine_mask import FlorenceRefineCrop, MaskedRefinePaste, _box_for_target
from al1s_resources.bootstrap import with_refinement_bounds


class RefineRegionTest(unittest.TestCase):
    def setUp(self):
        self.image = torch.rand(1, 320, 400, 3)
        self.clip = Mock()
        self.crop = RefineCrop()
        self.paste = RefinePaste()

    def test_crop_uses_context_but_paste_only_changes_the_target(self):
        self.clip.decode.side_effect = ['[100,200,300,400,"collar"]', "YES"]
        patch, region = self.crop.locate(self.image, self.clip, "修改衣领，保留脸")
        self.assertGreater(patch.shape[2], 80)
        self.assertEqual(self.paste.check_lazy_status(self.image, region), ["edited"])
        final, = self.paste.paste(self.image, region, torch.zeros_like(patch))
        outside = torch.ones((320, 400), dtype=torch.bool)
        outside[64:128, 40:120] = False
        self.assertTrue(torch.equal(final[:, outside], self.image[:, outside]))
        self.assertFalse(torch.equal(final[:, ~outside], self.image[:, ~outside]))

    def test_only_empty_request_skips_sampler(self):
        _, empty = self.crop.locate(self.image, self.clip, " ")
        self.assertEqual(self.paste.check_lazy_status(self.image, empty), [])
        self.assertIs(self.paste.paste(self.image, empty)[0], self.image)
        self.assertEqual(empty[3], "skipped_empty")
        for req, answers, reason in [("整图重绘以外", ["[]"], "full_no_target"),
                             ("修饰衣领", ["not JSON"], "full_invalid_box"),
                             ("修饰衣领", ['[0,0,1000,1000,"collar"]'], "full_invalid_box"),
                             ("修饰衣领", ['[10,10,500,500,"collar"]', "NO", "NO"], "full_unconfirmed")]:
            self.clip.decode.side_effect = answers
            _, region = self.crop.locate(self.image, self.clip, req)
            self.assertEqual(self.paste.check_lazy_status(self.image, region), ["edited"])
            self.assertEqual(region[2:], ((0, 0, 400, 320), reason))

    def test_wider_verified_area_can_be_used(self):
        self.clip.decode.side_effect = ['```json\n[{"bbox_2d":[300,300,400,400],"label":"collar"}]\n```', "NO", "Yes."]
        _, region = self.crop.locate(self.image, self.clip, "领口加一枚别针")
        self.assertEqual(region[3], "local_approx")
        self.assertGreater(region[2][2]-region[2][0], 40)

    def test_shoulder_landmarks_distinguish_edit_from_preservation(self):
        self.assertTrue(_targets_chest("补全胸前的衣料，保持眼睛不变"))
        self.assertFalse(_targets_chest("换眼镜，保持胸部不变"))
        points = [None] * 18
        for i,x,y in ((0,200,70),(2,140,130),(5,260,130)):
            points[i] = SimpleNamespace(x=x,y=y)
        pose = SimpleNamespace(body=SimpleNamespace(keypoints=points))
        l,t,r,b = _chest_bounds([pose],400,320)
        self.assertTrue(l < 200 < r and 130 < t < b < 240)
        self.assertIsNone(_chest_bounds([pose,pose],400,320))

    def test_save_receipt_attaches_to_the_owned_image_output(self):
        class Save:
            def process(self,*args):
                return {"ui":{"images":[{"filename":"out.png"}]}}
        save = with_refinement_bounds(Save)()
        region = ((),(),None,"skipped_empty")
        self.assertEqual(save.process(None,"file","id",refinement_region=region)["ui"],
                         {"images":[{"filename":"out.png"}],"al1s_refinement":["skipped_empty"]})
        self.assertNotIn("al1s_refinement",save.process(None,"file","id")["ui"])
        full = (0,0,800,1200)
        region = (full, (100,200,700,1000), (170,300,620,850), "local_approx", None)
        receipt = save.process(None,"file","id", self.image, region)["ui"]
        self.assertEqual(receipt["al1s_refinement_bounds"], [{"width":800,"height":1200,"box":[170,300,620,850]}])
        self.assertNotIn("al1s_refinement_bounds", save.process(None,"file","id", refinement_region=region)["ui"])

    def test_explicit_full_request_skips_localization(self):
        crop, region = self.crop.locate(self.image, self.clip, "整图重绘：调整色调")
        self.clip.tokenize.assert_not_called()
        self.assertIs(self.paste.paste(self.image, region, crop)[0], crop)

    def test_sdxl_rgb_paste_preserves_qwen_alpha_even_inside_target(self):
        original = torch.rand(1, 320, 400, 4)
        self.clip.decode.side_effect = ['[100,200,300,400,"collar"]', "YES"]
        crop, region = self.crop.locate(original, self.clip, "编辑衣领")
        final, = self.paste.paste(original, region, torch.zeros_like(crop[..., :3]))
        self.assertTrue(torch.equal(final[..., 3], original[..., 3]))
        self.assertTrue(torch.equal(final[:, :64], original[:, :64]))
        self.assertFalse(torch.equal(final[:, 80:100, 60:90, :3], original[:, 80:100, 60:90, :3]))

    def test_masked_refinement_preserves_the_hole_in_a_mask(self):
        mask = torch.zeros(320, 400)
        mask[80:150, 100:190] = 1
        mask[105:130, 125:155] = 0
        self.clip.decode.return_value = '"cream shirt"'
        with patch("al1s_resources.refine_mask._segment", return_value=(mask, "local")) as segment:
            crop, region, sampling = FlorenceRefineCrop().locate(self.image, self.clip, "更换内搭，保留眼睛")
            segment.assert_called_once_with(self.image, "cream shirt")
        self.assertEqual(int(sampling.sum()), int(mask.sum()))
        final, = MaskedRefinePaste().paste(self.image, region, torch.zeros_like(crop))
        self.assertTrue(torch.equal(final[:, mask == 0], self.image[:, mask == 0]))
        self.assertFalse(torch.equal(final[:, mask > 0], self.image[:, mask > 0]))
        self.assertIsNone(_box_for_target([[0,0,400,320]], (400,320)))


if __name__ == "__main__":
    unittest.main()
