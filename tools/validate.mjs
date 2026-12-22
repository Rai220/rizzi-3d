// glTF validation + model statistics.   node tools/validate.mjs [file.vrm]
import fs from 'node:fs';
import validator from 'gltf-validator';

const file = process.argv[2] ?? 'public/models/rizzi.vrm';
const data = new Uint8Array(fs.readFileSync(file));
const r = await validator.validateBytes(data, { uri: 'rizzi.glb', maxIssues: 0 });
const i = r.issues;
console.log(`${file}: ${(data.length / 1048576).toFixed(2)} MiB`);
console.log(`errors ${i.numErrors}, warnings ${i.numWarnings}, infos ${i.numInfos}, hints ${i.numHints}`);
const by = {};
for (const m of i.messages) (by[`${['ERROR', 'WARN', 'INFO', 'HINT'][m.severity]} ${m.code}`] ??= []).push(m);
for (const [k, v] of Object.entries(by)) console.log(`  ${k} x${v.length}  e.g. ${v[0].pointer ?? ''} ${v[0].message}`);
const s = r.info;
console.log(`triangles ${s.totalTriangleCount}, vertices ${s.totalVertexCount}, draw calls ${s.drawCallCount}, materials ${s.materialCount}, max joints/vertex ${s.maxInfluences}`);
process.exit(i.numErrors ? 1 : 0);
