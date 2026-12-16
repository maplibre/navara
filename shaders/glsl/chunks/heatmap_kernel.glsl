// The heatmap kernel's Gaussian, shared by the vertex shader that sizes the
// quad and the fragment shader that evaluates it; the two must agree.
// standard: maplibre-gl-js heatmap.vertex.glsl, ref:
// https://github.com/maplibre/maplibre-gl-js/blob/main/src/shaders/glsl/heatmap.vertex.glsl

// 1 / sqrt(2 * PI)
#define GAUSS_COEF 0.3989422804014327
// The kernel's radius, in standard deviations.
#define HEATMAP_KERNEL_SIGMAS 3.0
