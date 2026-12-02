// Underwater fog: exponential fog of the water between the camera and what it
// sees (after shivaduke28, https://shivaduke28.github.io/yuruyuru-shader-meetup/).
// Prepended by the pass: chunks/depth_convention.glsl (nvr_readDepthCopy),
// takram's depth chunk (reverseLogDepth) and chunks/view_position_from_depth.glsl;
// three's <packing> comes with the effect material.

uniform sampler2D nvrDepth;
uniform float nvrCameraNear;
uniform float nvrCameraFar;
uniform mat4 nvrInverseProjection;
// Geodetic up at the camera, in view space.
uniform vec3 nvrUp;
// Heights above the camera, in meters: the water surface, the map surface
// (never positive: the desc keeps it under the camera) and the top of the
// bottom layer.
uniform float nvrSurface;
uniform float nvrGround;
uniform float nvrBottomTop;
// Extinction per meter at the map surface, per channel, decaying upward by
// exp(-nvrFalloff * height above the map surface).
uniform vec3 nvrWaterDensity;
uniform float nvrFalloff;
uniform float nvrBottomDensity;
// Colour the water scatters in, and the bottom layer's colour.
uniform vec3 nvrColor;
uniform vec3 nvrBottomColor;
// Toward the sun, in view space; its strength and the Henyey-Greenstein g.
uniform vec3 nvrSunDirection;
uniform float nvrSunIntensity;
uniform float nvrPhaseG;
// The sine of the sun's elevation, 0 at and below the horizon: the sky and
// the sun both follow it.
uniform float nvrDaylight;

const int NVR_STEPS = 8;

// Length of the ray [0, d] under the plane `plane` meters above the camera.
float nvrLengthBelow(float plane, float rdY, float d) {
  if (abs(rdY) < 1e-6) return plane > 0.0 ? d : 0.0;
  float tCross = clamp(plane / rdY, 0.0, d);
  return rdY > 0.0 ? tCross : d - tCross;
}

// Extinction per meter at height y above the camera.
vec3 nvrDensity(float y) {
  return nvrWaterDensity * exp(-nvrFalloff * max(y - nvrGround, 0.0));
}

// Optical depth from height y straight up to the water surface.
vec3 nvrTauToSurface(float y) {
  float h = max(y - nvrGround, 0.0);
  float top = max(nvrSurface - nvrGround, 0.0);
  if (nvrFalloff < 1e-6) return nvrWaterDensity * max(top - h, 0.0);
  return nvrWaterDensity
    * (exp(-nvrFalloff * h) - exp(-nvrFalloff * top)) / nvrFalloff;
}

// Optical depth along the ray from the camera to distance t: the profile down
// to the map surface, the map surface's density below it. The exponents stay
// at or under 0, so nothing overflows however strong the falloff.
vec3 nvrTauAlong(float t, float rdY) {
  float tGround = rdY < 0.0 ? min(nvrGround / rdY, t) : t;
  float fv = nvrFalloff * rdY;
  float h0 = max(-nvrGround, 0.0);
  float atCamera = exp(-nvrFalloff * h0);
  // The linear form holds while the density changes little over the ray.
  vec3 above = abs(fv * tGround) < 1e-4
    ? nvrWaterDensity * atCamera * tGround
    : nvrWaterDensity
      * (atCamera - exp(-nvrFalloff * max(h0 + rdY * tGround, 0.0))) / fv;
  return above + nvrWaterDensity * (t - tGround);
}

// Optical depth of the bottom layer, everything under its top, along the ray
// from the camera to distance t.
float nvrBottomTauAlong(float t, float rdY) {
  return nvrBottomDensity * nvrLengthBelow(nvrBottomTop, rdY, t);
}

// Light reaching height y from above, through the water and the bottom layer.
vec3 nvrLightAt(float y) {
  float bottomAbove =
    nvrBottomDensity * max(nvrBottomTop - max(y, nvrGround), 0.0);
  return exp(-nvrTauToSurface(y) - bottomAbove);
}

// Henyey-Greenstein, scaled so g = 0 gives 1.
float nvrPhase(float cosTheta) {
  float g = nvrPhaseG;
  float denom = 1.0 + g * g - 2.0 * g * cosTheta;
  return (1.0 - g * g) / (denom * sqrt(denom));
}

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  float eyeDistance = nvr_eyeDistanceFromDepth(
    nvr_readDepthCopy(nvrDepth, uv), nvrCameraNear, nvrCameraFar);
  vec3 hit = nvr_viewPositionAtEyeDistance(uv, eyeDistance, nvrInverseProjection);
  float d = length(hit);
  vec3 dir = hit / d;
  float rdY = dot(dir, nvrUp);

  // The water on the ray: from the camera, or from the surface crossing while
  // the camera sits just above the surface (the hysteresis band).
  float tStart = nvrSurface < 0.0 && rdY < 0.0
    ? min(nvrSurface / rdY, d) : 0.0;
  float tEnd = tStart + nvrLengthBelow(nvrSurface, rdY, d);
  vec3 tauStart = nvrTauAlong(tStart, rdY);
  // The bottom layer lies under the surface, so all of it is in the water.
  float bottomStart = nvrBottomTauAlong(tStart, rdY);
  vec3 transmittance = exp(-(nvrTauAlong(tEnd, rdY) - tauStart)
    - (nvrBottomTauAlong(tEnd, rdY) - bottomStart));

  // Light the water and the bottom layer on the ray scatter toward the camera:
  // the sky from above and the sun, both dimmed by what lies over each point.
  float lightScale =
    nvrDaylight * (1.0 + nvrSunIntensity * nvrPhase(dot(dir, nvrSunDirection)));
  float dt = (tEnd - tStart) / float(NVR_STEPS);
  vec3 scattered = vec3(0.0);
  for (int i = 0; i < NVR_STEPS; i++) {
    float t0 = tStart + float(i) * dt;
    // Clamped: a grazing ray to the far plane puts midpoints over the surface.
    float y = min((t0 + 0.5 * dt) * rdY, nvrSurface);
    float bottom0 = nvrBottomTauAlong(t0, rdY);
    vec3 reach = exp(-(nvrTauAlong(t0, rdY) - tauStart)
      - (bottom0 - bottomStart));
    // What the step takes from the transmittance is what it scatters: exact
    // for the step's density, however long the step. The water and the bottom
    // layer share it by their optical depths.
    vec3 waterTau = nvrDensity(y) * dt;
    // Clamped: rounding can leave a step outside the layer slightly negative.
    float bottomTau = max(nvrBottomTauAlong(t0 + dt, rdY) - bottom0, 0.0);
    vec3 stepTau = waterTau + bottomTau;
    vec3 share = (1.0 - exp(-stepTau)) / max(stepTau, vec3(1e-30));
    // The bottom layer is lit where it is in the step, at or under its top.
    scattered += reach * share * lightScale
      * (waterTau * nvrColor * nvrLightAt(y)
        + bottomTau * nvrBottomColor * nvrLightAt(min(y, nvrBottomTop)));
  }

  outputColor = vec4(inputColor.rgb * transmittance + scattered, inputColor.a);
}
