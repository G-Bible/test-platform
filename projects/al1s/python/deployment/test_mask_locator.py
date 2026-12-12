import math
from pathlib import Path
import sys

import cv2
import numpy as np
import pytest

sys.path.insert(0,str(Path.cwd().parent/'al1s-deployment/comfy-resources'))
from al1s_resources.mask_locator.config import Area, load_config
from al1s_resources.mask_locator.backends import LocalBackends
from al1s_resources.mask_locator.geometry import COCO17, COCO18, normalize_keypoints, region_mask
from al1s_resources.mask_locator.guardrails import validate_mask
from al1s_resources.mask_locator.pipeline import locate_mask
from al1s_resources.mask_locator.postprocess import bbox_for, compute_inpaint_crop, stitch_back
from al1s_resources.mask_locator.router import route_prompt
from al1s_resources.mask_locator.types import BackendUnavailable, Candidate, MaskLocalizationError, RegionType as R


SHAPE = (360,280)
POINTS = {'nose':(140,54),'l_eye':(151,48),'r_eye':(129,48),'neck':(140,83),
          'l_shoulder':(181,94),'r_shoulder':(99,94),'l_hip':(166,195),'r_hip':(114,195),
          'l_elbow':(205,127),'r_elbow':(75,127),'l_wrist':(216,162),'r_wrist':(64,162),
          'l_knee':(168,254),'r_knee':(112,254),'l_ankle':(174,332),'r_ankle':(106,332)}


def rectangle(x0,y0,x1,y1,shape=SHAPE):
    result=np.zeros(shape,np.uint8)
    result[y0:y1,x0:x1]=255
    return result


@pytest.mark.parametrize('text, wanted, excluded',[
    ('修改上半身和腿部，保留脸和双手',(R.UPPER_BODY,R.LEGS),(R.FACE,R.HANDS)),
    ('upper_body - face - hands',(R.UPPER_BODY,),(R.FACE,R.HANDS)),
    ('edit the chest and waist, keep the eyes unchanged',(R.CHEST,R.WAIST_HIPS),(R.FACE,)),
    ('保留眼睛，修改腰腹和下半身',(R.WAIST_HIPS,R.LOWER_BODY),(R.FACE,)),
    ('修改手臂和手指',(R.ARMS,R.HANDS),()),
    ('repaint the whole body',(R.FULL_BODY,),()),
    ('modify face and hands',(R.FACE,R.HANDS),()),
    ('补全身体，只修改胸部，保留眼睛，其它保持原样',(R.CHEST,),(R.FACE,)),
    ('touch up the body, only modify the chest and waist, keep the eyes',(R.CHEST,R.WAIST_HIPS),(R.FACE,)),
    ('edit the body; edit chest only; preserve eyes',(R.CHEST,),(R.FACE,)),
    ('修改身体，只保留眼睛不变',(R.FULL_BODY,),(R.FACE,)),
    ('not only chest but also legs',(R.CHEST,R.LEGS),()),
    ('只修改角色的躯干区域，补全胸部，保留眼睛，其他区域保持原样',(R.CHEST,),(R.FACE,)),
    ('only edit the upper body, repair the chest and legs, keep the face',(R.CHEST,),(R.FACE,)),
    ('只修改躯干，保留眼睛',(R.UPPER_BODY,),(R.FACE,)),
    ('only modify the upper body, keep the head, arms, and hands, complete the missing parts, other areas remain the same',
     (R.UPPER_BODY,),(R.FACE,R.ARMS,R.HANDS)),
    ('change the torso, keep the head, arms, and hands, complete the legs',
     (R.UPPER_BODY,R.LEGS),(R.FACE,R.ARMS,R.HANDS)),
    ('修改上半身，保留头部，手臂和手部，补全腿部',(R.UPPER_BODY,R.LEGS),(R.FACE,R.ARMS,R.HANDS)),
])
def test_route_body(text,wanted,excluded):
    route=route_prompt(text)
    assert route.regions==wanted and route.exclude==excluded and route.phrase is None


@pytest.mark.parametrize('text,label',[('修改袖口，保留脸','cuffs'),('replace the red hat with a blue hat','red hat'),
                                      ('change collar keep face unchanged','collar')])
def test_route_custom(text,label):
    route=route_prompt(text)
    assert route.regions==(R.CUSTOM,) and route.phrase==label


def test_route_accepts_profiled_keyword_configuration():
    routing=load_config().routing
    custom=routing.model_copy(update={'keywords':{**routing.keywords,R.CHEST:'bustline'}})
    assert route_prompt('modify bustline',custom).regions==(R.CHEST,)
    assert route_prompt('modify chest',custom).regions==(R.CUSTOM,)


def test_normalization_of_coco18_and_wholebody():
    for layout,names in (('coco18',COCO18),('wholebody',COCO17)):
        raw=np.array([(*POINTS.get(name,(0,0)),1 if name in POINTS else 0) for name in names])
        norm=normalize_keypoints(raw,layout,.3)
        assert norm['r_shoulder']==POINTS['r_shoulder'] and norm['l_hip']==POINTS['l_hip']
        assert 'l_ear' not in norm


@pytest.mark.parametrize('region',[r for r in R if r!=R.CUSTOM])
def test_front_view_region_has_nonempty_mask_inside_foreground(region):
    person=rectangle(36,25,241,350)
    mask=region_mask(region,POINTS,person,load_config().geometry)
    assert mask.any() and not np.any(mask[person==0])
    if region==R.CHEST:
        assert mask[118,140] and not mask[65,140] and not mask[185,140]
    if region==R.LEGS:
        assert mask[255,168] and not mask[120,140]


def test_rotated_torso_and_single_visible_shoulder():
    cfg=load_config().geometry
    foreground=rectangle(0,0,280,360)
    rotation=np.array([[math.cos(.55),-math.sin(.55)],[math.sin(.55),math.cos(.55)]])
    pivot=np.array([140,175])
    def rotate(position):
        return tuple(np.rint(rotation@(np.asarray(position)-pivot)+pivot).astype(int))
    rotated={key:rotate(value) for key,value in POINTS.items()}
    complete=region_mask(R.CHEST,rotated,foreground,cfg)
    rotated.pop('l_shoulder')
    partial=region_mask(R.CHEST,rotated,foreground,cfg)
    x,y=rotate((140,122))
    assert complete[y,x] and partial[y,x]
    agreement=np.count_nonzero(complete&partial)/np.count_nonzero(complete|partial)
    assert agreement>.65


def test_cropped_portrait_and_truncated_legs():
    cfg=load_config().geometry
    foreground=rectangle(0,0,280,360)
    portrait={'l_shoulder':(245,321),'r_shoulder':(35,321),'nose':(140,195),
              'l_eye':(164,168),'r_eye':(116,168)}
    l,t,r,b=bbox_for(region_mask(R.CHEST,portrait,foreground,cfg))
    assert t<portrait['l_shoulder'][1] and b-t>32
    assert l>0 and r<280
    points={name:point for name,point in POINTS.items() if not name.endswith('_ankle')}
    assert region_mask(R.LEGS,points,foreground,cfg)[-1].any()


def test_area_and_component_guardrails():
    area=Area(min_area_ratio=.01,max_area_ratio=.5,max_components=1)
    assert validate_mask(rectangle(0,0,280,360),SHAPE,area)[1].startswith('area_out_of_range')
    assert validate_mask(rectangle(110,110,111,111),SHAPE,area)[0] is None
    islands=rectangle(10,10,72,50) | rectangle(120,121,182,162)
    assert validate_mask(islands,SHAPE,area)[1].startswith('excess_components')


class Cascade:
    def __init__(self, pose=True, open=True):
        self.calls=[]
        self.pose=pose
        self.open=open

    def specialized(self,region):
        self.calls.append(('specialized',region))
        if region==R.FACE:
            return [Candidate(rectangle(100,20,180,96),'face')]
        return [Candidate(rectangle(0,0,280,360),'overbroad')]

    def pose_geometry(self,region,*,protection=False):
        self.calls.append(('pose',region))
        if not self.pose:
            raise BackendUnavailable('pose_missing')
        return [Candidate(rectangle(91,92,186,147),'pose',.6,POINTS)]

    def open_vocab(self,spec,phrase):
        self.calls.append((spec.kind,phrase))
        if not self.open:
            raise BackendUnavailable('weights_missing')
        return [Candidate(rectangle(92,91,185,147),spec.kind)]


def test_pose_fallback_and_postprocess_protects_face():
    fake=Cascade()
    log=[]
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'修改胸部，保留眼睛','noobai_anime',
                       root=Path('.'),backends=fake,attempts=log)
    assert result.source_tier=='tier2_pose_geometry' and result.keypoints==POINTS
    assert not result.mask[:96,100:180].any()
    assert any(a.reason.startswith('area_out_of_range') for a in log)
    assert not any(name in {'sam3','florence_sam2'} for name,_ in fake.calls)


def test_protection_accepts_small_face_and_uses_narrower_body_target():
    class SmallFace(Cascade):
        def specialized(self,region):
            if region==R.FACE:
                raise BackendUnavailable('weights_missing')
            return super().specialized(region)

        def pose_geometry(self,region,*,protection=False):
            if region==R.FACE:
                assert protection
                return [Candidate(rectangle(119,92,128,104),'pose')]
            return super().pose_geometry(region,protection=protection)

    fake=SmallFace()
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'只修改角色的躯干区域，补全胸部，保留眼睛，其他区域保持原样',
                       'noobai_anime',root=Path('.'),backends=fake)
    assert result.mask.any() and not result.mask[92:104,119:128].any()
    assert not result.soft_mask[92:104,119:128].any()
    assert ('pose',R.CHEST) in fake.calls and ('pose',R.UPPER_BODY) not in fake.calls


def test_face_protection_can_extend_beyond_person_detector_bounds():
    config=load_config()
    source=LocalBackends(np.zeros((*SHAPE,3),np.uint8),config.profiles['noobai_anime'],config.geometry,Path('.'))
    source.__dict__['pose']=(POINTS,None)
    source.__dict__['foreground']=rectangle(85,108,195,350)
    assert not next(source.pose_geometry(R.FACE)).mask.any()
    protection=next(source.pose_geometry(R.FACE,protection=True)).mask
    assert protection[54,140] and not protection[147,140]


def test_open_vocab_custom_and_terminal_failure():
    image=np.zeros((*SHAPE,3),np.uint8)
    subject=Cascade(pose=False)
    result=locate_mask(image,'修改胸部','sdxl_realistic',root=Path('.'),backends=subject)
    assert result.source_tier=='tier3_open_vocab'
    subject.calls.clear()
    assert locate_mask(image,'修改袖口','sdxl_realistic',root=Path('.'),backends=subject).backend_name=='sam3'
    assert subject.calls==[('sam3','cuffs')]
    subject.open=False
    with pytest.raises(MaskLocalizationError) as error:
        locate_mask(image,'修改胸部','sdxl_realistic',root=Path('.'),backends=subject)
    assert {a.tier for a in error.value.attempts}=={'tier1_specialized','tier2_pose_geometry','tier3_open_vocab'}


def test_explicit_sam3_tries_text_segmentation_before_edit_geometry():
    image=np.zeros((*SHAPE,3),np.uint8)
    subject=Cascade()
    result=locate_mask(image,'修改胸前衣料，保留眼睛','noobai_anime',root=Path('.'),backends=subject,locator_backend='sam3')
    assert result.backend_name=='sam3'
    assert subject.calls==[('specialized',R.FACE),('sam3','chest area of the person')]
    subject.calls.clear()
    subject.open=False
    assert locate_mask(image,'修改胸前衣料','noobai_anime',root=Path('.'),backends=subject,
                       locator_backend='sam3').backend_name=='pose'


def test_sam3_filters_each_candidate_and_prefers_the_target_over_confidence():
    class ManyMasks(Cascade):
        def open_vocab(self,spec,phrase):
            return [Candidate(rectangle(90,82,92,85),'sam3',.99),
                    Candidate(rectangle(100,25,180,108),'sam3',.98),
                    Candidate(rectangle(50,210,115,250),'sam3',.97),
                    Candidate(rectangle(93,93,184,145),'sam3',.61)]

    attempts=[]
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'修改胸前衣料，保留眼睛','noobai_anime',root=Path('.'),
                       locator_backend='sam3',backends=ManyMasks(),attempts=attempts)
    assert result.backend_name=='sam3' and result.confidence==.61
    assert result.mask[128,145] and not result.mask[233,65]
    assert not result.mask[40,132] and not result.soft_mask[40,132]
    assert any('candidate 1: area_out_of_range' in a.reason for a in attempts)
    assert any('candidate 2: mostly_protected' in a.reason for a in attempts)
    assert any('candidate 3: eligible target_iou=0.000' in a.reason for a in attempts)
    assert any(a.reason=='selected candidate 4' for a in attempts)


def test_sam3_multi_candidate_without_geometry_can_use_protection_and_confidence():
    class NoGeometry(Cascade):
        def open_vocab(self,spec,phrase):
            return [Candidate(rectangle(85,69,155,127),'sam3',.99),
                    Candidate(rectangle(101,106,175,166),'sam3',.63)]

    attempts=[]
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'修改胸前衣料，保留眼睛','noobai_anime',root=Path('.'),
                       locator_backend='sam3',backends=NoGeometry(pose=False),attempts=attempts)
    assert result.backend_name=='sam3' and result.confidence==.63
    assert any(a.reason=='target_reference pose_missing' for a in attempts)
    assert any(a.reason=='selected candidate 2' for a in attempts)


def test_local_chest_mask_has_room_around_the_detection_and_keeps_protection():
    config=load_config()
    subject=Cascade()
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'修改胸前衣料，保留眼睛','noobai_anime',
                       root=Path('.'),config=config,backends=subject,locator_backend='sam3')
    assert result.bbox[0] < 92 and result.bbox[2] > 185
    assert not result.mask[20:96,100:180].any()


def test_sapiens2_uses_its_own_class_mapping_and_respects_face():
    labels=np.zeros(SHAPE,np.uint8)
    labels[15:75,100:180]=3
    labels[96:190,85:195]=23
    calls=[]
    def parser(image,path):
        calls.append(path.name)
        return labels
    result=locate_mask(np.zeros((*SHAPE,3),np.uint8),'修改躯干，保留眼睛','noobai_anime',root=Path('.'),
                       locator_backend='sapiens2',sapiens2=parser)
    assert calls==['sapiens2_0.4b_seg.safetensors']
    assert result.backend_name=='sapiens2' and result.mask[140,140] and not result.mask[45,140]


@pytest.mark.parametrize('shape,box',[((181,291),(1,2,47,109)),((263,153),(104,119,153,263))])
def test_crop_and_stitch_roundtrip_and_protected_pixels(shape,box):
    image=np.random.default_rng(17).integers(12,230,(*shape,4),dtype=np.uint8)
    mask=rectangle(*box,shape=shape)
    crop=compute_inpaint_crop(image,mask,target_size=256)
    assert all(n%64==0 for n in crop.image.shape[:2]) and max(crop.image.shape[:2])==256
    np.testing.assert_array_equal(stitch_back(image,crop.image,crop.soft_mask,crop),image)
    edited=crop.image[...,:3].copy()
    edited[...,0]+=8
    actual=stitch_back(image,edited,crop.soft_mask,crop)
    np.testing.assert_array_equal(actual[mask==0],image[mask==0])
    np.testing.assert_array_equal(actual[...,3],image[...,3])
    assert np.count_nonzero(actual[...,0]!=image[...,0])>0
