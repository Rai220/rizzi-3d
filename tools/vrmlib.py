"""Tiny dependency-light GLB/VRM reader-writer (numpy only).

The whole binary chunk is decoded into numpy arrays / raw image bytes on load and
re-packed from scratch on save, so meshes, materials and textures can be edited
freely without bookkeeping byte offsets.
"""
import json
import struct

import numpy as np

_CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_CT_INV = {np.dtype(v): k for k, v in _CT.items()}
_NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}
_NC_INV = {1: 'SCALAR', 2: 'VEC2', 3: 'VEC3', 4: 'VEC4', 16: 'MAT4'}


class Glb:
    def __init__(self, path):
        raw = open(path, 'rb').read()
        assert raw[:4] == b'glTF', 'not a GLB file'
        jlen = struct.unpack('<I', raw[12:16])[0]
        self.j = json.loads(raw[20:20 + jlen])
        blob = raw[20 + jlen + 8:]
        j = self.j
        # --- decode accessors -------------------------------------------------
        self.acc = []      # numpy arrays
        self.acc_meta = []  # leftover accessor json (normalized flag etc.)
        for a in j.get('accessors', []):
            self.acc.append(self._read_accessor(a, blob))
            self.acc_meta.append({k: a[k] for k in ('normalized', 'name') if k in a})
        # --- decode images ----------------------------------------------------
        self.images = []
        for im in j.get('images', []):
            bv = j['bufferViews'][im['bufferView']]
            o = bv.get('byteOffset', 0)
            self.images.append(bytes(blob[o:o + bv['byteLength']]))
        # element-array / array-buffer hints are regenerated on save
        self._index_acc = set()
        for m in j['meshes']:
            for p in m['primitives']:
                if 'indices' in p:
                    self._index_acc.add(p['indices'])

    def _read_accessor(self, a, blob):
        j = self.j
        dt = np.dtype(_CT[a['componentType']])
        nc = _NC[a['type']]
        cnt = a['count']
        if 'bufferView' in a:
            bv = j['bufferViews'][a['bufferView']]
            off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
            stride = bv.get('byteStride', 0)
            if stride and stride != dt.itemsize * nc:
                arr = np.zeros((cnt, nc), dt)
                for i in range(cnt):
                    arr[i] = np.frombuffer(blob, dt, nc, off + i * stride)
            else:
                arr = np.frombuffer(blob, dt, cnt * nc, off).reshape(cnt, nc).copy()
        else:
            arr = np.zeros((cnt, nc), dt)
        if 'sparse' in a:
            sp = a['sparse']
            ib = j['bufferViews'][sp['indices']['bufferView']]
            idt = np.dtype(_CT[sp['indices']['componentType']])
            idx = np.frombuffer(blob, idt, sp['count'], ib.get('byteOffset', 0) + sp['indices'].get('byteOffset', 0))
            vb = j['bufferViews'][sp['values']['bufferView']]
            val = np.frombuffer(blob, dt, sp['count'] * nc, vb.get('byteOffset', 0) + sp['values'].get('byteOffset', 0)).reshape(-1, nc)
            arr[idx] = val
        return arr[:, 0].copy() if nc == 1 else arr

    # ------------------------------------------------------------------ helpers
    def add_accessor(self, arr, index=False, normalized=False):
        arr = np.ascontiguousarray(arr)
        self.acc.append(arr)
        self.acc_meta.append({'normalized': True} if normalized else {})
        if index:
            self._index_acc.add(len(self.acc) - 1)
        return len(self.acc) - 1

    def add_image(self, data, name, mime='image/png'):
        self.images.append(data)
        self.j.setdefault('images', []).append({'name': name, 'mimeType': mime})
        return len(self.images) - 1

    def add_texture(self, image_index, sampler=0):
        self.j.setdefault('textures', []).append({'sampler': sampler, 'source': image_index})
        return len(self.j['textures']) - 1

    def mesh(self, name):
        return next(m for m in self.j['meshes'] if m['name'].startswith(name))

    def node(self, name):
        return next(i for i, n in enumerate(self.j['nodes']) if n.get('name') == name)

    def material_index(self, name):
        return next(i for i, m in enumerate(self.j['materials']) if m['name'] == name)

    def world_matrices(self):
        """World matrix (4x4, column-vector convention) of every node."""
        nodes = self.j['nodes']
        parent = {c: i for i, n in enumerate(nodes) for c in n.get('children', [])}
        loc = []
        for n in nodes:
            if 'matrix' in n:
                m = np.array(n['matrix'], float).reshape(4, 4).T
            else:
                t = np.array(n.get('translation', [0, 0, 0]), float)
                x, y, z, w = n.get('rotation', [0, 0, 0, 1])
                s = np.array(n.get('scale', [1, 1, 1]), float)
                r = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                              [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                              [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
                m = np.eye(4)
                m[:3, :3] = r * s
                m[:3, 3] = t
            loc.append(m)
        out = [None] * len(nodes)

        def w(i):
            if out[i] is None:
                out[i] = loc[i] if i not in parent else w(parent[i]) @ loc[i]
            return out[i]
        for i in range(len(nodes)):
            w(i)
        return out, parent

    # --------------------------------------------------------------------- save
    def save(self, path):
        j = self.j
        chunks = []
        views = []
        pos = 0

        def push(data, target=None):
            nonlocal pos
            pad = (-pos) % 4
            if pad:
                chunks.append(b'\0' * pad)
                pos += pad
            v = {'buffer': 0, 'byteOffset': pos, 'byteLength': len(data)}
            if target:
                v['target'] = target
            views.append(v)
            chunks.append(data)
            pos += len(data)
            return len(views) - 1

        vertex_acc = set()
        morph_acc = set()
        for m in j['meshes']:
            for p in m['primitives']:
                vertex_acc.update(p['attributes'].values())
                for t in p.get('targets', []):
                    morph_acc.update(t.values())
        accessors = []
        for i, arr in enumerate(self.acc):
            nc = 1 if arr.ndim == 1 else arr.shape[1]
            is_index = i in self._index_acc
            use_sparse = False
            if i in morph_acc and arr.ndim == 2 and len(arr) > 0:
                nz = np.flatnonzero(np.any(arr != 0, axis=1))
                if len(nz) < len(arr) * 0.6:
                    use_sparse = True
                    if len(nz) == 0:
                        nz = np.array([0], dtype=np.int64)
                    idt = np.uint16 if len(arr) <= 65535 else np.uint32
                    ibv = push(np.ascontiguousarray(nz.astype(idt)).tobytes())
                    vbv = push(np.ascontiguousarray(arr[nz]).tobytes())
                    a = {
                        'componentType': _CT_INV[arr.dtype],
                        'count': int(arr.shape[0]),
                        'type': _NC_INV[nc],
                        'sparse': {
                            'count': int(len(nz)),
                            'indices': {'bufferView': ibv, 'byteOffset': 0, 'componentType': _CT_INV[ np.dtype(idt)]},
                            'values': {'bufferView': vbv, 'byteOffset': 0},
                        },
                    }
            if not use_sparse:
                target = 34963 if is_index else (34962 if (i in vertex_acc or i in morph_acc) else None)
                a = {'bufferView': push(arr.tobytes(), target), 'byteOffset': 0,
                     'componentType': _CT_INV[arr.dtype], 'count': int(arr.shape[0]), 'type': _NC_INV[nc]}
            a.update(self.acc_meta[i])
            if arr.dtype == np.float32 and nc == 3 and len(arr):
                a['min'] = [float(x) for x in arr.min(0)]
                a['max'] = [float(x) for x in arr.max(0)]
            accessors.append(a)
        j['accessors'] = accessors
        for im, data in zip(j.get('images', []), self.images):
            im['bufferView'] = push(data)
            im.pop('uri', None)
        j['bufferViews'] = views
        blob = b''.join(chunks)
        blob += b'\0' * ((-len(blob)) % 4)
        j['buffers'] = [{'byteLength': len(blob)}]
        js = json.dumps(j, ensure_ascii=False, separators=(',', ':')).encode('utf8')
        js += b' ' * ((-len(js)) % 4)
        with open(path, 'wb') as f:
            f.write(b'glTF' + struct.pack('<II', 2, 12 + 8 + len(js) + 8 + len(blob)))
            f.write(struct.pack('<I', len(js)) + b'JSON' + js)
            f.write(struct.pack('<I', len(blob)) + b'BIN\0' + blob)
