"""Create an original two-part fixture in a new directory. No printer connection."""
import hashlib
import json
from pathlib import Path
import sys
import manifold3d as md
import trimesh

def block(x,y,z,center_z):
    return md.Manifold.cube((x,y,z),center=True).translate((0,0,center_z))

def plate(width):
    foot = block(110,62,3,1.5)
    for x in (-46,46):
        for y in (-22,22):
            foot -= md.Manifold.cylinder(5,2.1,quality=48).translate((x,y,-1))
    socket = block(22,28,12,9)
    return (foot+socket)-block(width,18.6,14,10)

def save(folder,name,solid,offset):
    mesh=solid.to_mesh()
    data=trimesh.Trimesh(mesh.vert_properties[:,:3],mesh.tri_verts,process=False).export(file_type='stl')
    (folder/name).write_bytes(data)
    return dict(stl=name,sha256=hashlib.sha256(data).hexdigest(),translateMm=offset)

def create(folder):
    folder.mkdir(mode=0o700,parents=True,exist_ok=False)
    base=save(folder,'socket.stl',plate(9.8),[0,0,0])
    slider=save(folder,'key.stl',block(10,18,17,8.5),[0,0,3.3])
    spec=dict(version=1,units='mm',fixed=base,moving=slider,
              motion=dict(type='linear',fromMm=[0,0,15],intervals=60),
              minGapMm=0.2,maxEndGapMm=0.35,
              edit=dict(part='fixed',feature='slot',axis='x',centerMm=[0,0,10],
                        sizeMm=[9.8,18.6,14],increaseByMm=0.1,steps=9,maxRemovalPct=1.5),
              coupon=dict(marginMm=[9,8,4]))
    (folder/'joint.json').write_text(json.dumps(spec,indent=2)+'\n')

if __name__=='__main__':
    create(Path(sys.argv[1]))
