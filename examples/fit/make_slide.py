"""Synthetic 16 mm linear motion. Generate local checks without printer instructions."""
import json
from pathlib import Path
import runpy
import sys

demo=runpy.run_path(str(Path(__file__).with_name('make_demo.py')))


def create(folder):
    folder.mkdir(mode=0o700,parents=True,exist_ok=False)
    bar=demo['block'](0.4,1,1,0.5)
    moving=demo['save'](folder,'tip.stl',bar,[8,0,0])
    fixed=demo['save'](folder,'rib.stl',bar,[1,0,0])
    for name,y,budget in [('sampled',0,None),('limited',0,1),('crossing',0,8),
                          ('near',1.05,8),('clear',1.35,8)]:
        motion=dict(type='linear',fromMm=[-16,0,0],intervals=4)
        if budget is not None:
            motion['maxExtraSamples']=budget
        spec=dict(version=1,units='mm',fixed=dict(fixed,translateMm=[1,y,0]),moving=moving,
                  motion=motion,minGapMm=0.2,maxEndGapMm=7)
        (folder/f'{name}.json').write_text(json.dumps(spec,indent=2)+'\n')


if __name__=='__main__':
    create(Path(sys.argv[1]))
