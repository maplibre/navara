precision highp float;
precision highp int;

#include "chunks/moving_object_pars.glsl"

// One texel per object, row-major in a target `nvr_moTargetWidth` wide.
uniform int nvr_moObjectCount;
uniform int nvr_moTargetWidth;

layout(location = 0) out vec4 nvr_moOut0;
layout(location = 1) out vec4 nvr_moOut1;

void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    int index = p.y * nvr_moTargetWidth + p.x;
    if (index >= nvr_moObjectCount) {
        nvr_moOut0 = vec4(0.0);
        nvr_moOut1 = vec4(0.0);
        return;
    }
    nvr_moEvaluate(index, nvr_moOut0, nvr_moOut1);
}
