import bpy as _folio_bpy
try:
    import numpy as _folio_np
    if not hasattr(_folio_np, "bool"):
        _folio_np.bool = _folio_np.bool_
    _s = _folio_bpy.context.scene
    _s.render.engine = 'CYCLES'
    _s.cycles.device = 'CPU'
    _s.cycles.use_denoising = False
except Exception:
    pass
import bpy
print("Blender objects:", len(bpy.data.objects))