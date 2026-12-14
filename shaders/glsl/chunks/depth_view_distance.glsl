// Eye-space distance along -z at a window depth, in the view's depth
// convention (chunks/depth_convention). For vertex and fragment shaders alike,
// so it declares no uniform: the including shader provides `projectionMatrix`
// and, with USE_LOGARITHMIC_DEPTH_BUFFER, `logDepthBufFC` (three declares it
// in fragment shaders only; a vertex shader defines it as its own uniform).
float nvr_viewDistanceAtDepth(float depth) {
#ifdef USE_LOGARITHMIC_DEPTH_BUFFER
    return exp2(2.0 * depth / logDepthBufFC) - 1.0;
#else
    #ifdef USE_REVERSED_DEPTH_BUFFER
        float ndcZ = depth;
    #else
        float ndcZ = depth * 2.0 - 1.0;
    #endif
    return projectionMatrix[3][2] / (ndcZ + projectionMatrix[2][2]);
#endif
}
