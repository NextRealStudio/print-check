"""Local, declarative rigid-body fit tests. Input folders never supply executable code."""
import argparse
from collections import deque
import hashlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile

import manifold3d as md
import numpy as np
from scipy.spatial.transform import Rotation
import trimesh

EPS = 0.00005   # mm^3, numerical noise only
DIST = 0.00001  # mm, numerical noise only
LIMIT = 16 * 1024 * 1024


class Invalid(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Invalid(message)


def keys(value, required, optional=()):
    required = set(required.split())
    require(isinstance(value, dict) and required <= value.keys() <= required.union(optional),
            'Missing or unexpected fields. Check the assembly schema.')


def number(n, lo=-5000, hi=5000):
    require(type(n) in (int,float) and lo <= n <= hi, 'Non-finite or out-of-range dimension.')
    return float(n)


def vector(v, lo=-5000, hi=5000):
    require(isinstance(v,list) and len(v)==3, 'Expected an XYZ vector.')
    return np.array([number(q,lo,hi) for q in v])


def unique(items):
    result = dict(items)
    require(len(items)==len(result), 'Repeated JSON key.')
    return result


def read(root, rel, suffix, limit):
    require(isinstance(rel,str) and rel.lower().endswith(suffix) and len(rel)<=500 and
            not any(c in rel for c in ('\\',':','\0')), 'Expected a relative input filename.')
    path = root
    for part in rel.split('/'):
        require(part not in ('','.','..'), 'Keep inputs under the root.')
        path = path / part
        require(not path.is_symlink(), 'Symlinks are not supported.')
    require(path.is_file() and path.resolve(strict=True).is_relative_to(root),
            'Missing or invalid input file.')
    before=path.lstat()
    require(before.st_nlink==1 and 0<before.st_size<=limit, 'Linked, empty or oversized input file.')
    with path.open('rb') as stream:
        opened=os.fstat(stream.fileno())
        require(opened.st_nlink==1 and os.path.samestat(before,opened) and
                path.resolve(strict=True)==path,'Use regular files without links.')
        data = stream.read(limit+1)
    require(len(data)==opened.st_size==before.st_size, 'Unexpected input size.')
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def valid(solid):
    require(solid.status()==md.Error.NoError, 'Geometry operation failed.')
    return solid


def volume(solid):
    v = float(valid(solid).volume())
    require(math.isfinite(v) and v >= -EPS, 'Invalid solid volume.')
    return max(0.,v)


def body(solid):
    require(volume(solid)>EPS and len(solid.decompose())==1, 'Expected one connected solid.')
    return solid


def bounds(solid):
    return np.array(solid.bounding_box()).reshape((2,3))


def decode(data):
    mesh=trimesh.load_mesh(io.BytesIO(data),file_type='stl')
    require(0<len(mesh.faces)<=140000 and np.isfinite(mesh.vertices).all() and
            np.max(np.abs(mesh.vertices))<=5000 and mesh.is_volume and mesh.body_count==1,
            'Use one closed, consistently wound part in millimeters, up to 140000 triangles.')
    return body(md.Manifold(md.Mesh(mesh.vertices.astype(np.float32),mesh.faces.astype(np.uint32))))


def encode(solid):
    mesh=body(solid).to_mesh()
    data=trimesh.Trimesh(mesh.vert_properties[:,:3],mesh.tri_verts,process=False).export(file_type='stl')
    require(len(data)<=LIMIT, 'STL too large to recheck.')
    return data,decode(data)


def load_part(root, part):
    keys(part,'stl sha256 translateMm',['rotateDeg'])
    data=read(root,part['stl'],'.stl',LIMIT)
    require(digest(data)==part['sha256'], 'Geometry changed. Verify the pose and rebind the STL digest.')
    rot=vector(part.get('rotateDeg',[0,0,0]),-360,360)
    shift=vector(part['translateMm'])
    return data,decode(data),rot,shift


def place(part, solid):
    return valid(solid.rotate(part[2]).translate(part[3]))


def unplace(part, solid):
    rot=Rotation.from_euler('xyz',part[2],degrees=True).as_matrix().T
    return valid(solid.translate(-part[3]).transform(np.column_stack((rot,[0,0,0]))))


class LinearPath(list):
    """Keep the original unrounded vector for bounding and refining intervals."""

    def __init__(self,start,budget):
        super().__init__()
        self.start=start
        self.budget=budget


def path_samples(motion):
    require(isinstance(motion,dict), 'Specify the motion.')
    kind=motion.get('type')
    if kind=='static':
        keys(motion,'type')
        return [({'position':'end'},lambda b:b)]
    count=motion.get('intervals')
    require(type(count) is int and 1<=count<=180, 'Use 1 to 180 motion intervals.')
    samples=[]
    if kind=='linear':
        keys(motion,'type fromMm intervals',['maxExtraSamples'])
        start=vector(motion['fromMm'])
        require(np.linalg.norm(start)>DIST, 'Use a nonzero translation or static motion.')
        if 'maxExtraSamples' in motion:
            budget=motion['maxExtraSamples']
            require(type(budget) is int and 1<=budget<=256,'Use 1 to 256 additional samples.')
            samples=LinearPath(start,budget)
        for i in range(count+1):
            delta=start*((count-i)/count)
            samples.append((dict(offsetMm=delta.round(7).tolist()),lambda b,d=delta:b.translate(d)))
    elif kind=='hinge':
        keys(motion,'type pivotMm axis fromDeg intervals')
        axis=vector(motion['axis'])
        p=vector(motion['pivotMm'])
        angle=number(motion['fromDeg'],-360,360)
        require(np.linalg.norm(axis)>DIST and abs(angle)>DIST,'Specify hinge axis and nonzero angle.')
        axis=axis/np.linalg.norm(axis)
        for i in range(count+1):
            a=angle*((count-i)/count)
            r=Rotation.from_rotvec(axis*math.radians(a)).as_matrix()
            t=np.column_stack((r,p-r@p))
            samples.append((dict(angleDeg=round(a,7)),lambda b,m=t:b.transform(m)))
    else:
        raise Invalid('Unsupported motion.')
    return samples


def probe(fixed,current,lower,end=False,strict=False):
    overlap=valid(fixed ^ valid(current))
    v=volume(overlap)
    # min_gap is capped by the search radius. Expand only on saturation.
    a,b=bounds(fixed),bounds(current)
    floor=float(np.linalg.norm(np.maximum(0,np.maximum(a[0]-b[1],b[0]-a[1]))))
    ceiling=float(np.linalg.norm(np.maximum(a[1],b[1])-np.minimum(a[0],b[0])))+1
    radius=max(1.,floor+0.001,lower+0.001)
    gap=0.
    if v<=EPS:
        while True:
            gap=float(fixed.min_gap(current,radius))
            require(math.isfinite(gap) and 0<=gap<=radius, 'Cannot measure surface separation.')
            if gap<radius-1e-8:
                break
            require(radius<ceiling,'Gap measurement saturated.')
            radius=min(radius*2,ceiling)
        # A tiny fully contained piece can have separated surfaces despite overlap.
        if strict and not overlap.is_empty():
            gap=0.
    regions=[]
    if end and v>EPS:
        fragments=[s for s in overlap.decompose() if volume(s)>EPS]
        regions=sorted(bounds(s).round(6).tolist() for s in fragments)[:12]
    return v,gap,regions


def refine(fixed,moving,path,lower,upper,points):
    """Prove separation where possible. Ambiguous intervals never imply a pass."""
    meta=dict(nominalSamples=len(path),maxExtraSamples=path.budget,extraSamples=0)
    if any(v>EPS or gap+DIST<lower for _,v,gap in points.values()) or points[len(path)-1][2]>upper+DIST:
        return dict(meta,outcome='sample_failed')

    # Distances to a fixed solid change by at most the translation length.
    # At any point add the two endpoint inequalities and divide by two.
    # Keep strictly positive separation even if the spec allows contact.
    stride=float(np.linalg.norm(path.start))/(len(path)-1)
    pending=deque()
    bounds_mm=[]

    def separated(bound):
        return bound>DIST and bound+DIST>=lower

    def consider(left,right):
        bound=(points[left][2]+points[right][2]-stride*(right-left))*0.5
        if separated(bound):
            bounds_mm.append(bound)
        else:
            pending.append((left,right))

    for i in range(len(path)-1):
        consider(i,i+1)
    if pending:
        # The hull contains the entire straight sweep, including for concave
        # models. A clear hull can resolve sliding contact at a constant gap.
        # A hull collision cannot be used to infer a collision of the part.
        hull=valid(md.Manifold.batch_hull([moving,moving.translate(path.start)]))
        if not hull.is_empty() and valid(fixed ^ hull).is_empty():
            gap=float(fixed.min_gap(hull,lower+1))
            if math.isfinite(gap) and separated(gap):
                return dict(meta,outcome='bounded',method='swept_hull',
                            lowerBoundMm=math.floor(gap*1e7)/1e7)
    while pending:
        left,right=pending.popleft()
        mid=(left+right)*0.5
        if meta['extraSamples']>=path.budget or not left<mid<right:
            interval=[points[t][0]['offsetMm'] for t in (left,right)]
            return dict(meta,outcome='inconclusive',unresolvedIntervals=len(pending)+1,
                        exampleIntervalMm=interval)
        delta=path.start*((len(path)-1-mid)/(len(path)-1))
        v,gap,_=probe(fixed,moving.translate(delta),lower,strict=True)
        points[mid]=({'offsetMm':delta.round(7).tolist()},v,gap)
        meta['extraSamples']+=1
        if v>EPS or gap+DIST<lower:
            return dict(meta,outcome='sample_failed')
        consider(left,mid)
        consider(mid,right)
    return dict(meta,outcome='bounded',method='endpoint_distances',
                lowerBoundMm=math.floor(min(bounds_mm)*1e7)/1e7)


def evaluate(fixed, moving, samples, lower, upper):
    points={}
    adaptive=isinstance(samples,LinearPath)
    for i,(pose,transform) in enumerate(samples):
        v,gap,end_regions=probe(fixed,transform(moving),lower,i==len(samples)-1,adaptive)
        points[i]=(pose,v,gap)
    if adaptive:
        coverage=refine(fixed,moving,samples,lower,upper,points)
    worst=0.
    hits=violations=0
    closest=math.inf
    first=None
    worst_at=None
    for i,t in enumerate(sorted(points)):
        pose,v,gap=points[t]
        closest=min(closest,gap)
        hits+=int(v>EPS)
        if v>EPS or gap+DIST<lower:
            violations+=1
            if first is None:
                first=dict(index=i,**pose,overlapMm3=round(v,7),gapMm=round(gap,7))
        if v>worst:
            worst=v
            worst_at=dict(index=i,**pose)
    reason=('interference' if hits else 'insufficient_gap' if violations
            else 'end_too_far' if gap>upper+DIST else 'within_sampled_limits')
    report=dict(status='clear' if reason=='within_sampled_limits' else 'issues',
                reason=reason,samples=len(points),positiveSamples=hits,
                belowLimitOrOverlapping=violations,firstIssue=first,maxOverlapMm3=round(worst,7),
                maxOverlapAt=worst_at if worst>EPS else None,endOverlapMm3=round(v,7),
                endOverlapBoxesMm=end_regions,minGapMm=round(closest,7),endGapMm=round(gap,7))
    if adaptive:
        report['coverage']=coverage
        if coverage['outcome']=='inconclusive':
            report.update(status='unknown',reason='unresolved_clearance')
    return report


def context(spec,root):
    keys(spec,'version units fixed moving motion minGapMm maxEndGapMm',['edit','coupon'])
    require(spec['units']=='mm' and type(spec['version']) is int and spec['version']==1,
            'Expected version 1 and explicit millimeters.')
    lower=number(spec['minGapMm'],0,100)
    upper=number(spec['maxEndGapMm'],lower,100)
    samples=path_samples(spec['motion'])
    parts=[load_part(root,spec[key]) for key in ('fixed','moving')]
    return parts,samples,lower,upper


def result(status,action,summary):
    return dict(schemaVersion='0.1',status=status,nextAction=action,summary=summary,
                printAuthorized=False,physicalFit='not_tested')


def edit_recipe(edit,parts):
    fields='part feature increaseByMm steps maxRemovalPct'
    require(isinstance(edit,dict) and edit.get('part') in ('fixed','moving'), 'Declare which part may change.')
    index=int(edit['part']=='moving')
    original=parts[index][1]
    strength=number(edit.get('maxRemovalPct'),0.0001,30)
    steps=edit.get('steps')
    require(type(steps) is int and 1<=steps<=24,'Use 1 to 24 positive increments.')
    step=number(edit.get('increaseByMm'),0.001,10)
    if edit.get('feature')=='slot':
        keys(edit,fields+' axis centerMm sizeMm')
        center=vector(edit['centerMm'])
        size=vector(edit['sizeMm'],0.01,5000)
        require(edit['axis'] in ('x','y','z'),'Specify slot axis.')
        axis='xyz'.index(edit['axis'])
        initial=float(size[axis])
        label='slotWidthMm'
        def cut(value):
            dims=size.copy()
            dims[axis]=value
            return original-md.Manifold.cube(dims,center=True).translate(center)
        # Input STL may be rounded to float32. Never allow a silent second cut.
        require(abs(volume(original)-volume(cut(initial)))<=max(EPS,volume(original)*1e-7),
                'The initial slot dimensions disagree with the input STL.')
        dims=[str(d) for d in size]
        dims[axis]=label
        cutter='  translate('+str(center.tolist())+') cube(['+', '.join(dims)+'], center=true);'
    elif edit.get('feature')=='top_chamfer_x':
        keys(edit,fields)
        (x0,y0,z0),(x1,y1,z1)=bounds(original)
        reach=float(max(x1-x0,y1-y0,z1-z0)+2)
        cx=float((x0+x1)/2)
        require(steps*step<min((y1-y0)/2,z1-z0),'Chamfer exceeds model bounds.')
        label='edgeChamferMm'
        initial=0.
        def cut(value):
            model=original
            for y,angle in [(y1-value,45),(y0+value,135)]:
                tool=md.Manifold.cube([2*reach,reach,2*reach]).translate([-reach,0,-reach])
                model-=tool.rotate([angle,0,0]).translate([cx,y,z1])
            return model
        cutter='\n'.join(
            f'  translate([{cx}, {y} {op} {label}, {z1}]) rotate([{angle},0,0]) '
            f'translate([{-reach},0,{-reach}]) cube([{2*reach},{reach},{2*reach}]);'
            for y,op,angle in [(y1,'-',45),(y0,'+',135)])
    else:
        raise Invalid('Unsupported edit. Only slot and top_chamfer_x are allowed.')
    def scad(value):
        return (f'// Local test candidate in mm. Keep source.stl beside this file.\n'
                f'{label} = {value};\nassert({label} >= {initial} && {label} <= {initial+step*steps});\n'
                'difference() {\n  import("source.stl", convexity=16);\n'+cutter+'\n}\n')
    return index,initial,step,steps,strength,label,cut,scad


def search(recipe,parts,models,samples,lower,upper):
    index,initial,step,count,ceiling,label,cut,scad=recipe
    attempts=[]
    original_volume=volume(parts[index][1])
    for n in range(1,count+1):
        value=round(initial+n*step,8)
        trial={'valueMm':value}
        attempts.append(trial)
        try:
            candidate=cut(value)
            removed=100*(1-volume(candidate)/original_volume)
            trial['removedPct']=round(removed,6)
            if removed>ceiling:
                trial['reason']='removal_limit'
                break
            if removed<=0.:
                trial['reason']='no_material_removed'
                continue
            # Reopen the exact bytes that the agent would receive.
            data,solid=encode(candidate)
            removed=100*(1-volume(solid)/original_volume)
            if removed>ceiling or removed<=0.:
                trial['reason']='check_exported_volume'
                continue
            new=models.copy()
            new[index]=place(parts[index],solid)
            check=evaluate(*new,samples,lower,upper)
        except (Invalid,ValueError,RuntimeError):
            trial['reason']='invalid_candidate'
            continue
        trial.update(reason=check['reason'],gapMm=check['minGapMm'],overlapMm3=check['maxOverlapMm3'])
        if check['status']=='clear':
            info=dict(part=['fixed','moving'][index],parameter=label,fromMm=initial,toMm=value,
                      removedPct=round(removed,6),recheck=check,sha256=digest(data))
            return info,attempts,new,(index,data,scad(value))
    return None,attempts,models,None


def crop_base(margins,models,parts,samples,lower,upper):
    fixed,moving=models
    envelope=np.stack([bounds(f(moving)) for _,f in samples])
    lo=envelope[:,0].min(0)
    hi=envelope[:,1].max(0)
    # Include the swept region plus a guard for measuring separation.
    guard=max(upper,lower)+0.01
    require(np.min(margins)>guard,'Each coupon margin must exceed maxEndGapMm plus 0.01 mm.')
    region=md.Manifold.cube(hi-lo+2*margins).translate(lo-margins)
    cropped=body(fixed ^ region)
    out,roundtrip=encode(unplace(parts[0],cropped))
    verified=place(parts[0],roundtrip)
    core=md.Manifold.cube(hi-lo+2*guard).translate(lo-guard)
    a=valid(fixed ^ core)
    b=valid(verified ^ core)
    diff=volume(a-b)+volume(b-a)
    require(volume(a)>EPS and diff<=max(EPS,volume(a)*1e-6),'Contact region changed after cropping.')
    check=evaluate(verified,moving,samples,lower,upper)
    require(check['status']=='clear','The exported coupon did not pass the motion test.')
    ratio=volume(verified)/volume(fixed)
    require(ratio<0.999,'The crop would not make the fixed part smaller.')
    info=dict(fixedFraction=round(ratio,6),regionMm=bounds(core).round(6).tolist(),
              differenceMm3=round(diff,7),recheck=check,sha256=digest(out))
    return out,info


def export_files(root,spec,parts,update,coupon):
    # Re-checkable files with controlled relative names, no overwrites or user code.
    files={}
    revised={k:v for k,v in spec.items() if k not in ('edit','coupon')}
    for index,name in enumerate(('fixed','moving')):
        data=parts[index][0]
        if update and index==update[0]:
            files['source.stl']=data
            files['candidate.scad']=update[2].encode()
            data=update[1]
        files[name+'.stl']=data
        revised[name]=dict(spec[name],stl=name+'.stl',sha256=digest(data))
    files['recheck.json']=(json.dumps(revised,indent=2)+'\n').encode()
    if coupon is not None:
        files['coupon.stl']=coupon
        proof=dict(revised,fixed=dict(revised['fixed'],stl='coupon.stl',sha256=digest(coupon)))
        files['test.json']=(json.dumps(proof,indent=2)+'\n').encode()
    dest=Path(tempfile.mkdtemp(prefix='fit-',dir=root))
    try:
        for name,data in files.items():
            with (dest/name).open('xb') as f:
                f.write(data)
        return {name:(dest/name).relative_to(root).as_posix() for name in files}
    except Exception:
        shutil.rmtree(dest,ignore_errors=True)
        raise



def run(root,rel,export):
    spec=json.loads(read(root,rel,'.json',32768),object_pairs_hook=unique)
    parts,samples,lower,upper=context(spec,(root/rel).parent)
    models=[place(p,p[1]) for p in parts]
    baseline=evaluate(*models,samples,lower,upper)
    passed=baseline['status']=='clear'
    report=result(baseline['status'],'review_clearance_and_test' if passed else 'review_cad',
                  'Within the declared limits at sampled poses.' if passed else 'Input pair fails a declared fit check.')
    report.update(baseline=baseline,sourceSHA256=[digest(p[0]) for p in parts],
                  limits=dict(minGapMm=lower,maxEndGapMm=upper,numericVolumeMm3=EPS,numericDistanceMm=DIST),
                  notes=['Rigid pair only. Unsampled poses, deformation, strength and actual fit are unverified.',
                         'Gap is the nearest surface distance anywhere on the parts. Zero permits contact.'])
    if 'coverage' in baseline:
        report['notes'][0]='Straight rigid translation only. Gap bounds use numerical tolerances. Physical fit remains unverified.'
        report['notes'].append('minGapMm is the smallest observed sample gap. Use coverage.lowerBoundMm for a conservative path bound when available.')
        if passed:
            report['summary']='The modeled linear path meets the clearance bound and the final pose check.'
        elif baseline['status']=='unknown':
            report.update(nextAction='review_motion',
                          summary='Clearance between samples is unresolved. Review the interval or refine the path.')
    update=coupon=None
    allowed=passed
    if 'edit' in spec:
        recipe=edit_recipe(spec['edit'],parts)
        if baseline['status']=='issues':
            proposal,attempts,models,update=search(recipe,parts,models,samples,lower,upper)
            report.update(proposal=proposal,attempts=attempts)
            if proposal:
                report.update(nextAction='review_proposal_and_test',
                              summary='Original pair fails. A bounded candidate passes the sampled checks after STL export.')
                if 'coverage' in baseline:
                    report['summary']='Original pair fails. The proposed STL meets the linear path bound and final pose check.'
                allowed=True
    if 'coupon' in spec:
        keys(spec['coupon'],'marginMm')
        margins=vector(spec['coupon']['marginMm'],0.01,500)
        if allowed:
            try:
                coupon,report['coupon']=crop_base(margins,models,parts,samples,lower,upper)
            except (ValueError,RuntimeError) as exc:
                report['coupon']=dict(status='unavailable',reason=str(exc) if isinstance(exc,Invalid)
                                      else 'Could not verify the cropped geometry.')
                report['nextAction']='review_coupon'
                allowed=False
    if export and allowed and (update or coupon):
        report['files']=export_files(root,spec,parts,update,coupon)
    elif export:
        report['files']={}
        report['notes'].append('No files written. Require a verified change or a smaller verified fit coupon.')
    return report


def main():
    parser=argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument('--root',type=Path,required=True)
    parser.add_argument('--spec',required=True)
    parser.add_argument('--export',action='store_true')
    args=parser.parse_args()
    try:
        report=run(args.root.resolve(strict=True),args.spec,args.export)
        print(json.dumps(report,allow_nan=False))
        return {'clear':0,'issues':1,'unknown':2}[report['status']]
    except Exception as exc:
        reason=str(exc) if isinstance(exc,Invalid) else 'Invalid inputs or failed geometry. Review files and poses.'
        print(json.dumps(result('unknown','review_inputs',reason)))
        return 2


if __name__=='__main__':
    sys.exit(main())
