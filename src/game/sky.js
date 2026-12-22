import * as THREE from 'three';

export function createSky(radius = 40) {
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(radius, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: { top: { value: new THREE.Color('#cfeaf2') }, mid: { value: new THREE.Color('#f7f4f1') }, bottom: { value: new THREE.Color('#e9e4e6') } },
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `varying vec3 vP; uniform vec3 top; uniform vec3 mid; uniform vec3 bottom;
        void main(){ float h = normalize(vP).y; vec3 c = mix(mid, top, smoothstep(0.0, 0.75, h)); c = mix(c, bottom, smoothstep(0.0, -0.4, h));
        gl_FragColor = vec4(c, 1.0); }`,
    }),
  );
  sky.renderOrder = -10;
  return sky;
}
